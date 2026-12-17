param(
    [string]$LauncherDir = $PSScriptRoot,
    [string]$TaskName = 'DevSpaceUltra_HealthMonitor',
    [string]$AgentTaskName = 'DevSpaceUltra_LocalAgent',
    [switch]$ConfirmInstall
)
$ErrorActionPreference = 'Stop'
if (-not $ConfirmInstall) { throw 'Explicit -ConfirmInstall required. This installs only a read-only diagnostic task.' }
. (Join-Path $PSScriptRoot 'service-common.ps1')
$ctx = Get-ServiceContext $LauncherDir
$monitor = $ctx.monitorScript
if (-not (Test-Path -LiteralPath $monitor -PathType Leaf)) { throw 'Monitor script missing.' }
$preflightScript = Join-Path $ctx.launcherDir 'preflight-service-dirs.js'
if (-not (Test-Path -LiteralPath $preflightScript -PathType Leaf)) { throw 'Preflight script missing.' }
$preflightRaw = & $ctx.nodeExe $preflightScript --service-config $ctx.serviceConfigPath --json
if ($LASTEXITCODE -ne 0) { throw "Service directory preflight failed: $($preflightRaw | Out-String)" }
$agentTask = Get-ScheduledTask -TaskName $AgentTaskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($agentTask) { Assert-ServiceTask $agentTask $ctx }
if (Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue) {
    throw 'Existing task is not replaced. Inspect and explicitly reconcile it.'
}
$monitorSha256 = (Get-FileHash -LiteralPath $monitor -Algorithm SHA256).Hash.ToLowerInvariant()
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $ctx.nodeExe -Argument ('"' + $monitor + '"') -WorkingDirectory $ctx.launcherDir
# Indefinite repetition; no service restart action or privileged principal.
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'DevSpace Ultra read-only health monitor; never restarts agent' | Out-Null
Write-Host "[MONITOR_REGISTERED] $TaskName | ReleaseDir=$($ctx.releaseDir) | LauncherDir=$($ctx.launcherDir) | MonitorSha256=$monitorSha256. Inspect Task Scheduler last result and private monitor-health record."
