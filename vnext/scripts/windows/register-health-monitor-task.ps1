param(
    [string]$LauncherDir = $PSScriptRoot,
    [string]$TaskName = 'DevSpaceUltra_HealthMonitor',
    [switch]$ConfirmInstall
)
$ErrorActionPreference = 'Stop'
if (-not $ConfirmInstall) { throw 'Explicit -ConfirmInstall required. This installs only a read-only diagnostic task.' }
. (Join-Path $PSScriptRoot 'service-common.ps1')
$ctx = Get-ServiceContext $LauncherDir
$monitor = Join-Path $ctx.launcherDir 'monitor-agent-health.js'
if (-not (Test-Path -LiteralPath $monitor -PathType Leaf)) { throw 'Monitor script missing.' }
if (Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue) {
    throw 'Existing task is not replaced. Inspect and explicitly reconcile it.'
}
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $ctx.nodeExe -Argument ('"' + $monitor + '"') -WorkingDirectory $ctx.launcherDir
# Indefinite repetition; no service restart action or privileged principal.
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'DevSpace Ultra read-only health monitor; never restarts agent' | Out-Null
Write-Host "[MONITOR_REGISTERED] $TaskName. Inspect Task Scheduler last result and private monitor-health record."
