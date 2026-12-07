param(
    [ValidateSet('auto', 'x64', 'arm64', 'all')]
    [string]$Arch = 'auto',
    [string]$OutDir = ''
)
$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$vnextRoot = Resolve-Path (Join-Path $scriptDir '..\..')
$sourceFile = Join-Path $scriptDir 'shutdown-watcher.cs'
if (-not (Test-Path -LiteralPath $sourceFile)) {
    throw "Missing source file: $sourceFile"
}
if (-not $OutDir) {
    $OutDir = Join-Path $vnextRoot 'dist\windows'
}
if (-not (Test-Path -LiteralPath $OutDir)) {
    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
}

function Resolve-TargetArches([string]$Requested) {
    if ($Requested -eq 'all') { return @('x64', 'arm64') }
    if ($Requested -ne 'auto') { return @($Requested) }
    $procArch = ($env:PROCESSOR_ARCHITECTURE + '').ToUpperInvariant()
    if ($procArch -eq 'ARM64') { return @('arm64') }
    return @('x64')
}

function Resolve-CscExe([string]$TargetArch) {
    $root = $env:SystemRoot
    if (-not $root) { $root = $env:WINDIR }
    if ($TargetArch -eq 'arm64') {
        $candidates = @(
            (Join-Path $root 'Microsoft.NET\FrameworkArm64\v4.0.30319\csc.exe'),
            (Join-Path $root 'Microsoft.NET\Framework64\v4.0.30319\csc.exe')
        )
    } else {
        $candidates = @(
            (Join-Path $root 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
            (Join-Path $root 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
        )
    }
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c)) { return $c }
    }
    throw "No .NET csc.exe compiler found for target architecture '$TargetArch'."
}

$targets = Resolve-TargetArches $Arch
foreach ($target in $targets) {
    $csc = Resolve-CscExe $target
    $outExe = Join-Path $OutDir "shutdown-watcher-$target.exe"
    $platformFlag = if ($target -eq 'x64') { '/platform:x64' } else { '/platform:anycpu' }
    $args = @(
        '/nologo',
        '/target:winexe',
        '/optimize+',
        $platformFlag,
        "/out:$outExe",
        '/reference:System.dll',
        '/reference:System.Windows.Forms.dll',
        $sourceFile
    )
    $output = & $csc @args 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "csc compilation failed for ${target}: $($output | Out-String)"
    }
    $hash = (Get-FileHash -LiteralPath $outExe -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Host "[BUILD] $target -> $outExe (sha256=$hash)"
}
