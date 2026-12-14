param(
    [string]$LauncherDir = $PSScriptRoot,
    [string]$AgentTaskName = 'DevSpaceUltra_LocalAgent',
    [string]$MonitorTaskName = 'DevSpaceUltra_HealthMonitor',
    [int]$MaxRecordAgeSeconds = 180,
    [switch]$RequireExecuted,
    [switch]$RequireHealthy,
    [switch]$AllowMissingAgentTask,
    [switch]$Json
)
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'service-common.ps1')

$ctx = Get-ServiceContext $LauncherDir
$preflightScript = Join-Path $ctx.launcherDir 'preflight-service-dirs.js'
if (-not (Test-Path -LiteralPath $preflightScript -PathType Leaf)) {
    throw "Preflight script missing: '$preflightScript'"
}
$preflightRaw = & $ctx.nodeExe $preflightScript --service-config $ctx.serviceConfigPath --json
$preflightExit = $LASTEXITCODE
$preflight = $null
try { if ($preflightRaw) { $preflight = $preflightRaw | ConvertFrom-Json } } catch {}
if ($preflightExit -ne 0 -or -not $preflight -or -not $preflight.ok) {
    $msg = if ($preflight -and $preflight.error) { $preflight.error } else { ($preflightRaw | Out-String).Trim() }
    throw "Service directory preflight failed: $msg"
}

$agentTask = Get-ScheduledTask -TaskName $AgentTaskName -TaskPath '\' -ErrorAction SilentlyContinue
if (-not $agentTask) {
    if (-not $AllowMissingAgentTask) {
        throw "Agent Scheduled Task '$AgentTaskName' is not registered."
    }
} else {
    Assert-ServiceTask $agentTask $ctx
}

$monitorTask = Get-ScheduledTask -TaskName $MonitorTaskName -TaskPath '\' -ErrorAction SilentlyContinue
if (-not $monitorTask) {
    throw "Health Monitor Scheduled Task '$MonitorTaskName' is not registered."
}
if ($monitorTask.State -notin @('Ready', 'Running')) {
    throw "Health Monitor Scheduled Task '$MonitorTaskName' is not enabled/ready (state=$($monitorTask.State))."
}
Assert-HealthMonitorTask $monitorTask $ctx

$monitorSha256 = (Get-FileHash -LiteralPath $ctx.monitorScript -Algorithm SHA256).Hash.ToLowerInvariant()
$monitorInfo = Get-ScheduledTaskInfo -TaskName $MonitorTaskName -TaskPath '\'
$hasExecuted = ($null -ne $monitorInfo.LastRunTime -and $monitorInfo.LastRunTime.Year -ge 2020)
$lastRunAgeSeconds = if ($hasExecuted) { [Math]::Round(((Get-Date) - $monitorInfo.LastRunTime).TotalSeconds, 1) } else { $null }

$readScript = @'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { assertPrivateDirectory, assertPrivateFile, readBoundedJson } = require(process.argv[1]);
const controlDir = process.argv[2];
const deviceId = process.argv[3];
const hash = crypto.createHash('sha256').update(deviceId.toLowerCase()).digest('hex');
const reportPath = path.join(controlDir, hash + '.monitor-health.json');
if (!fs.existsSync(reportPath)) {
  console.log(JSON.stringify({ exists: false, reportPath }));
  process.exit(0);
}
assertPrivateDirectory(controlDir);
assertPrivateFile(reportPath);
const data = readBoundedJson(reportPath, 4096);
if (!data || data.version !== 1 || typeof data.deviceId !== 'string' || data.deviceId.toLowerCase() !== deviceId.toLowerCase() ||
    !['HEALTHY', 'EXPECTED_STOP', 'PENDING', 'ALERT'].includes(data.phase) ||
    typeof data.recordedAt !== 'string' || !Number.isFinite(Date.parse(data.recordedAt))) {
  throw new Error('INVALID_MONITOR_HEALTH_RECORD');
}
console.log(JSON.stringify({ exists: true, reportPath, record: data }));
'@
$ipcSecurityPath = Join-Path $ctx.launcherDir 'ipc-security.js'
$recordRaw = & $ctx.nodeExe -e $readScript $ipcSecurityPath $preflight.controlDir $ctx.deviceId
if ($LASTEXITCODE -ne 0 -or -not $recordRaw) {
    throw 'Unable to read or verify private monitor-health record.'
}
$recordInfo = $recordRaw | ConvertFrom-Json
$record = $recordInfo.record
$recordAgeSeconds = if ($recordInfo.exists -and $record.recordedAt) {
    [Math]::Round(((Get-Date).ToUniversalTime() - ([DateTimeOffset]$record.recordedAt).UtcDateTime).TotalSeconds, 1)
} else {
    $null
}

$ipcStatus = Get-ServiceIpcStatus $ctx
$agentInfo = if ($agentTask) { Get-ScheduledTaskInfo -TaskName $AgentTaskName -TaskPath '\' } else { $null }

$failures = @()
if ($RequireExecuted) {
    if (-not $hasExecuted) {
        $failures += 'MONITOR_TASK_NEVER_EXECUTED'
    } elseif ($lastRunAgeSeconds -gt $MaxRecordAgeSeconds) {
        $failures += "MONITOR_TASK_STALE_RUN (${lastRunAgeSeconds}s > ${MaxRecordAgeSeconds}s)"
    }
    if (-not $recordInfo.exists) {
        $failures += 'MONITOR_RECORD_MISSING'
    } elseif ($recordAgeSeconds -gt $MaxRecordAgeSeconds) {
        $failures += "MONITOR_RECORD_STALE (${recordAgeSeconds}s > ${MaxRecordAgeSeconds}s)"
    }
}
if ($recordInfo.exists -and $record.phase -eq 'ALERT') {
    $failures += "MONITOR_PHASE_ALERT:$($record.reason)"
}
if ($RequireHealthy -and (-not $recordInfo.exists -or $record.phase -ne 'HEALTHY')) {
    $actualPhase = if ($recordInfo.exists) { $record.phase } else { 'MISSING' }
    $failures += "MONITOR_NOT_HEALTHY:$actualPhase"
}
# Fail-closed observability rule: LastTaskResult=0 does NOT prove health when IPC or monitor record indicates degradation/failure.
if ($ipcStatus -and $ipcStatus.recoveryDiagnostic -and $ipcStatus.recoveryDiagnostic.state -eq 'FAIL_CLOSED') {
    $failures += "RECOVERY_FAIL_CLOSED:$($ipcStatus.recoveryDiagnostic.reason)"
}

$summary = [ordered]@{
    ok = ($failures.Count -eq 0)
    deviceId = $ctx.deviceId
    releaseDir = $ctx.releaseDir
    launcherDir = $ctx.launcherDir
    monitorScriptSha256 = $monitorSha256
    agentTask = if ($agentTask) {
        [ordered]@{
            name = $AgentTaskName
            state = $agentTask.State.ToString()
            lastRunTime = if ($agentInfo -and $agentInfo.LastRunTime.Year -ge 2020) { $agentInfo.LastRunTime.ToString('o') } else { $null }
            lastTaskResult = if ($agentInfo) { $agentInfo.LastTaskResult } else { $null }
        }
    } else { $null }
    monitorTask = [ordered]@{
        name = $MonitorTaskName
        state = $monitorTask.State.ToString()
        hasExecuted = $hasExecuted
        lastRunTime = if ($hasExecuted) { $monitorInfo.LastRunTime.ToString('o') } else { $null }
        lastRunAgeSeconds = $lastRunAgeSeconds
        lastTaskResult = $monitorInfo.LastTaskResult
    }
    monitorRecord = if ($recordInfo.exists) {
        [ordered]@{
            path = $recordInfo.reportPath
            phase = $record.phase
            reason = $record.reason
            recordedAt = $record.recordedAt
            ageSeconds = $recordAgeSeconds
        }
    } else { $null }
    ipcOk = [bool]($ipcStatus -and $ipcStatus.ok)
    ipcError = if ($ipcStatus -and -not $ipcStatus.ok) { $ipcStatus.error } else { $null }
    failures = $failures
}

if ($Json) {
    Write-Output ($summary | ConvertTo-Json -Depth 6)
} else {
    Write-Host "[VERIFY_MONITOR] Device=$($summary.deviceId) | Release=$($summary.releaseDir) | MonitorSha256=$monitorSha256"
    Write-Host "  MonitorTask : $($summary.monitorTask.name) state=$($summary.monitorTask.state) executed=$hasExecuted lastResult=$($summary.monitorTask.lastTaskResult)"
    if ($summary.monitorRecord) {
        Write-Host "  MonitorState: $($summary.monitorRecord.phase) | $($summary.monitorRecord.reason) | recordedAt=$($summary.monitorRecord.recordedAt)"
    } else {
        Write-Host '  MonitorState: <MISSING>'
    }
    if ($failures.Count -gt 0) {
        Write-Host "[VERIFY_FAIL] $($failures -join '; ')" -ForegroundColor Red
    } else {
        Write-Host '[VERIFY_PASS] Agent task, Health Monitor task, and diagnostic record verified.' -ForegroundColor Green
    }
}

if ($failures.Count -gt 0) { exit 1 }
exit 0
