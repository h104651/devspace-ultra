param(
    [ValidateSet('auto', 'x64', 'arm64', 'all')]
    [string]$Arch = 'auto',
    [string]$OutDir = '',
    [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$vnextRoot = (Resolve-Path (Join-Path $scriptDir '..\..')).Path
$sourceFile = Join-Path $scriptDir 'shutdown-watcher.cs'
if (-not (Test-Path -LiteralPath $sourceFile)) {
    throw "Missing source file: $sourceFile"
}
if (-not $OutDir) {
    $OutDir = Join-Path $vnextRoot 'dist\windows'
}

function Get-Sha256Hex([string]$LiteralPath) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $stream = [System.IO.File]::OpenRead($LiteralPath)
    try {
        $bytes = $sha.ComputeHash($stream)
        return ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
    } finally {
        $stream.Dispose()
        $sha.Dispose()
    }
}

$sourceHash = Get-Sha256Hex $sourceFile
$gitCommit = 'unknown'
try {
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if ($gitCmd) {
        $rev = & $gitCmd.Source -C $vnextRoot rev-parse HEAD 2>$null
        if ($LASTEXITCODE -eq 0 -and $rev -match '^[0-9a-fA-F]{40}$') {
            $gitCommit = $rev.Trim().ToLowerInvariant()
        }
    }
} catch {}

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

if ($VerifyOnly) {
    foreach ($target in $targets) {
        $outExe = Join-Path $OutDir "shutdown-watcher-$target.exe"
        $manifestPath = Join-Path $OutDir "shutdown-watcher-$target.manifest.json"
        if (-not (Test-Path -LiteralPath $outExe)) {
            throw "Native helper binary missing for ${target}: $outExe"
        }
        if (-not (Test-Path -LiteralPath $manifestPath)) {
            throw "Native helper manifest missing for ${target}: $manifestPath"
        }
        $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
        $actualHash = Get-Sha256Hex $outExe
        if ($manifest.arch -cne $target) {
            throw "Manifest arch mismatch for ${target}: expected '$target', got '$($manifest.arch)'"
        }
        if ($manifest.sourceSha256 -cne $sourceHash) {
            throw "Native helper source SHA-256 mismatch for ${target}: helper is stale relative to shutdown-watcher.cs"
        }
        if ($manifest.binarySha256 -cne $actualHash) {
            throw "Native helper binary SHA-256 mismatch for ${target}: expected '$($manifest.binarySha256)', actual '$actualHash'"
        }
        Write-Host "[VERIFY] $target -> $outExe (sha256=$actualHash, sourceSha256=$sourceHash, commit=$($manifest.commit))"
    }
    exit 0
}

if (-not (Test-Path -LiteralPath $OutDir)) {
    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
}

foreach ($target in $targets) {
    $csc = Resolve-CscExe $target
    $outExe = Join-Path $OutDir "shutdown-watcher-$target.exe"
    $manifestPath = Join-Path $OutDir "shutdown-watcher-$target.manifest.json"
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
    $hash = Get-Sha256Hex $outExe
    $manifest = [ordered]@{
        schemaVersion = 1
        arch = $target
        binaryName = "shutdown-watcher-$target.exe"
        binarySha256 = $hash
        sourceSha256 = $sourceHash
        commit = $gitCommit
        platformFlag = $platformFlag
        compiler = $csc
        builtAt = (Get-Date).ToUniversalTime().ToString('o')
    }
    [System.IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 4), [System.Text.UTF8Encoding]::new($false))
    Write-Host "[BUILD] $target -> $outExe (sha256=$hash, sourceSha256=$sourceHash, commit=$gitCommit)"
}
