param(
    [string]$DeviceId = '',
    [string]$ConfigDir = '',
    [string]$TaskName = 'DevSpaceUltra_LocalAgent',
    [string]$LogFile = ''
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'service-common.ps1')
$ctx = Get-ServiceContext $PSScriptRoot $DeviceId $ConfigDir
$task = Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($task) { Assert-ServiceTask $task $ctx; Write-Host "[TASK] $TaskName : $($task.State)" }
$st = Get-ServiceIpcStatus $ctx
if (-not $st -or -not $st.ok) {
    Write-Host '[NOT_VERIFIED] Target daemon unavailable. Inspect target log and lock before recovery.' -ForegroundColor Yellow
    if ($st -and $st.lastKnownHealth) {
        $h = $st.lastKnownHealth
        Write-Host "[LAST_KNOWN_HEALTH] $($h.phase) | $($h.reason) | $($h.recordedAt) | worker exit: $($h.exitCode)" -ForegroundColor Yellow
    }
    if ($st -and $st.recoveryDiagnostic) {
        $d = $st.recoveryDiagnostic
        Write-Host "[RECOVERY_DIAGNOSTIC] $($d.state) | $($d.reason) | $($d.recordedAt)" -ForegroundColor Yellow
    }
    Write-Host "Configured log: $(Join-Path $ctx.logDir 'agent-daemon.log')"
    exit 1
}
Assert-ServiceStatus $st $ctx -RequireWorker
Write-Host "[LOCAL_RUNNING] Device: $($st.deviceId) | Name: $($st.agentName) | Daemon: $($st.daemonPid) | Agent: $($st.agentPid) | Lock owner: $($st.lockOwnerPid)"
Write-Host "Log: $($st.logFile)"
if (-not $st.gatewayConnection -or -not $st.gatewayConnection.recentAck) {
    $state = if ($st.gatewayConnection) { $st.gatewayConnection.state } else { 'UNKNOWN_LEGACY_WORKER' }
    Write-Host "[GATEWAY_NOT_VERIFIED] $state | No recent authenticated heartbeat ACK." -ForegroundColor Yellow
    exit 1
}
Write-Host "[GATEWAY_ACK_RECENT] $($st.gatewayConnection.lastAckAt) | Age: $($st.gatewayConnection.ageMs) ms" -ForegroundColor Green
exit 0
