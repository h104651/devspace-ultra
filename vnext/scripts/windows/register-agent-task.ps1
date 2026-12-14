param(
    [string]$LauncherDir = $PSScriptRoot,
    [string]$TaskName = 'DevSpaceUltra_LocalAgent',
    [int]$DelaySeconds = 10,
    [string]$UserId = ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name),
    [switch]$ReplaceExisting,
    [switch]$SkipNativeHelper
)

$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'service-common.ps1')
$ctx = Get-ServiceContext $LauncherDir
$resolvedLauncherDir = $ctx.launcherDir
$vbsPath = $ctx.vbsPath
$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ((Get-PrincipalSid $UserId) -ne $currentSid) { throw 'Only current user may register this service.' }
$existing = Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($existing) {
    if (-not $ReplaceExisting -or $existing.State -notin @('Ready', 'Disabled') -or (Get-PrincipalSid $existing.Principal.UserId) -ne $currentSid) {
        throw 'Existing task requires explicit migration, same user, and confirmed stopped state.'
    }
}
if (-not (Test-Path $vbsPath)) {
    throw "launch-daemon.vbs not found in '$resolvedLauncherDir'"
}

$preflightScript = Join-Path $resolvedLauncherDir 'preflight-service-dirs.js'
if (-not (Test-Path -LiteralPath $preflightScript -PathType Leaf)) {
    throw "Required preflight helper missing: '$preflightScript'"
}
$preflightRaw = & $ctx.nodeExe $preflightScript --service-config $ctx.serviceConfigPath --create-missing --json
$preflightExit = $LASTEXITCODE
$preflightResult = $null
try { if ($preflightRaw) { $preflightResult = $preflightRaw | ConvertFrom-Json } } catch {}
if ($preflightExit -ne 0 -or -not $preflightResult -or -not $preflightResult.ok) {
    $errDetail = if ($preflightResult -and $preflightResult.error) { $preflightResult.error } else { ($preflightRaw | Out-String).Trim() }
    throw "Deployment directory preflight failed before switching Scheduled Task: $errDetail"
}

if (-not $SkipNativeHelper) {
    $provisionScript = Join-Path $resolvedLauncherDir 'provision-native-helper.ps1'
    if (Test-Path -LiteralPath $provisionScript) {
        & $provisionScript -ReleaseDir $ctx.releaseDir -Arch auto
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to provision Windows native helper into '$($ctx.releaseDir)' (exit=$LASTEXITCODE)."
        }
    }
}

Write-Host '====================================================' -ForegroundColor Cyan
Write-Host '  Registering DevSpace Ultra Agent Scheduled Task   ' -ForegroundColor Cyan
Write-Host '====================================================' -ForegroundColor Cyan

$action = New-ScheduledTaskAction `
    -Execute (Join-Path $env:SystemRoot 'System32\wscript.exe') `
    -Argument "`"$vbsPath`"" `
    -WorkingDirectory $resolvedLauncherDir

$trigger = New-ScheduledTaskTrigger -AtLogOn -User $UserId
$trigger.Delay = "PT${DelaySeconds}S"

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit (New-TimeSpan -Days 0)

$principal = New-ScheduledTaskPrincipal `
    -UserId $UserId `
    -LogonType Interactive `
    -RunLevel Limited

Register-ScheduledTask `
    -TaskName $TaskName `
    -TaskPath '\' `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Principal $principal `
    -Description 'DevSpace Ultra Local Outbound Agent Background Daemon (Least-Privilege)' `
    -Force:([bool]$existing) | Out-Null

Write-Host "[SUCCESS] Scheduled Task registered: $TaskName" -ForegroundColor Green
Write-Host "  User      : $UserId (Interactive, Limited)" -ForegroundColor Gray
Write-Host "  Launcher  : $vbsPath" -ForegroundColor Gray
Write-Host "  Trigger   : At User Logon (+${DelaySeconds}s delay)" -ForegroundColor Gray
Write-Host '  Policy    : IgnoreNew, ExecutionTimeLimit=0, RestartOnFailure=3/1m (fail-closed exits return 0)' -ForegroundColor Gray
