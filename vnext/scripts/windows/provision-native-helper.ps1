param(
    [string]$ReleaseDir = '',
    [ValidateSet('auto', 'x64', 'arm64', 'all')]
    [string]$Arch = 'auto',
    [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$buildScript = Join-Path $scriptDir 'build-shutdown-watcher.ps1'
if (-not (Test-Path -LiteralPath $buildScript)) {
    throw "Missing build script: $buildScript"
}

if (-not $ReleaseDir) {
    $ReleaseDir = (Resolve-Path (Join-Path $scriptDir '..\..')).Path
} else {
    $ReleaseDir = (Resolve-Path -LiteralPath $ReleaseDir).Path
}

$outDir = Join-Path $ReleaseDir 'dist\windows'

if ($VerifyOnly) {
    & $buildScript -Arch $Arch -OutDir $outDir -VerifyOnly
    if ($LASTEXITCODE -ne 0) { throw "Native helper verification failed (exit=$LASTEXITCODE)." }
} else {
    & $buildScript -Arch $Arch -OutDir $outDir
    if ($LASTEXITCODE -ne 0) { throw "Native helper build failed (exit=$LASTEXITCODE)." }
    & $buildScript -Arch $Arch -OutDir $outDir -VerifyOnly
    if ($LASTEXITCODE -ne 0) { throw "Native helper post-build verification failed (exit=$LASTEXITCODE)." }
}

# Verify native execution on the host architecture when that architecture was targeted.
$hostArch = if (($env:PROCESSOR_ARCHITECTURE + '').ToUpperInvariant() -eq 'ARM64') { 'arm64' } else { 'x64' }
$shouldProbeHost = ($Arch -eq 'auto' -or $Arch -eq 'all' -or $Arch -eq $hostArch)
if ($shouldProbeHost) {
    $hostExe = Join-Path $outDir "shutdown-watcher-$hostArch.exe"
    if (-not (Test-Path -LiteralPath $hostExe)) {
        throw "Expected host native helper missing at '$hostExe'"
    }
    $probedFt = (& $hostExe --probe-creation-filetime $PID 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $probedFt -notmatch '^[1-9]\d{16,18}$') {
        throw "Native helper execution probe failed for $hostExe (exit=$LASTEXITCODE, out='$probedFt')"
    }
    $expectedFt = (Get-Process -Id $PID -ErrorAction Stop).StartTime.ToFileTimeUtc().ToString()
    if ($probedFt -cne $expectedFt) {
        throw "Native helper FILETIME mismatch (expected=$expectedFt, actual=$probedFt)"
    }
    Write-Host "[PROVISION_OK] Host ($hostArch) native helper verified: $hostExe (pid=$PID, filetime=$probedFt)"
}
