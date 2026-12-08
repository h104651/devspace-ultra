param(
    [Parameter(Mandatory = $true)]
    [string]$StagingRoot,
    [string]$DotnetExe = '',
    [string]$AndroidBuildSdk = '',
    [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'

if ($env:GITHUB_ACTIONS -eq 'true' -or $env:RUNNER_ENVIRONMENT -eq 'github-hosted') {
    throw 'Refusing local acceptance entry point inside a GitHub-hosted environment.'
}
if (($env:PROCESSOR_ARCHITECTURE + '').ToUpperInvariant() -ne 'ARM64') {
    throw 'Local Phase 4 native acceptance requires native Windows ARM64.'
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$vnextRoot = (Resolve-Path (Join-Path $scriptDir '..\..')).Path
$staging = (Resolve-Path -LiteralPath $StagingRoot).Path
$dl = Join-Path $staging 'dl'
$stage = Join-Path $staging 'stage'

function Assert-NativeArm64Pe([string]$LiteralPath) {
    if (-not (Test-Path -LiteralPath $LiteralPath -PathType Leaf)) {
        throw "Missing native ARM64 PE binary: $LiteralPath"
    }
    $bytes = [System.IO.File]::ReadAllBytes($LiteralPath)
    if ($bytes.Length -lt 64 -or [BitConverter]::ToUInt16($bytes, 0) -ne 0x5a4d) {
        throw "Invalid DOS signature: $LiteralPath"
    }
    $pe = [BitConverter]::ToInt32($bytes, 0x3c)
    if ($pe -lt 0 -or $pe -gt ($bytes.Length - 6) -or [BitConverter]::ToUInt32($bytes, $pe) -ne 0x4550) {
        throw "Invalid PE header: $LiteralPath"
    }
    if ([BitConverter]::ToUInt16($bytes, $pe + 4) -ne 0xaa64) {
        throw "Expected native ARM64 PE machine (0xaa64) for: $LiteralPath"
    }
}

$node = (Get-Command node.exe -ErrorAction Stop).Source
Assert-NativeArm64Pe $node

if (-not $DotnetExe) {
    $candidateDotnet = Join-Path $staging 'dotnet8\dotnet.exe'
    if (Test-Path -LiteralPath $candidateDotnet -PathType Leaf) {
        $DotnetExe = $candidateDotnet
    } else {
        $DotnetExe = (Get-Command dotnet.exe -ErrorAction Stop).Source
    }
}
Assert-NativeArm64Pe $DotnetExe
$dotnetRoot = Split-Path -Parent $DotnetExe

$gitCommand = (Get-Command git.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$gitExecPath = (& $gitCommand --exec-path).Trim()
if ($LASTEXITCODE -ne 0 -or -not $gitExecPath) { throw 'Git exec-path unavailable' }
$git = $null
foreach ($start in @((Split-Path $gitCommand -Parent), $gitExecPath)) {
    $cur = [System.IO.Path]::GetFullPath($start)
    for ($i = 0; $i -lt 4; $i++) {
        foreach ($prefix in @('clangarm64', 'mingw64')) {
            $cand = Join-Path $cur "$prefix\bin\git.exe"
            if (Test-Path -LiteralPath $cand -PathType Leaf) {
                try {
                    Assert-NativeArm64Pe $cand
                    $git = $cand
                    break
                } catch {}
            }
        }
        if ($git) { break }
        $parent = Split-Path $cur -Parent
        if (-not $parent -or $parent -eq $cur) { break }
        $cur = $parent
    }
    if ($git) { break }
}
if (-not $git) { throw 'Native ARM64 Git executable not found' }

if (-not $AndroidBuildSdk) {
    $AndroidBuildSdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
}

$flutterArm64DartArchive = Join-Path $dl 'dart-sdk-windows-arm64.zip'
$flutterArm64DartSha = (Get-FileHash -LiteralPath $flutterArm64DartArchive -Algorithm SHA256).Hash.ToLowerInvariant()
$pyExe = Join-Path $stage 'python313\tools\python.exe'
Assert-NativeArm64Pe $pyExe
$pyVersion = (& $pyExe -I --version).Trim()
if ($LASTEXITCODE -ne 0 -or $pyVersion -notmatch '^Python 3\.13\.[0-9]+$') {
    throw "Unexpected staged Python version: $pyVersion"
}

$savedEnv = @{}
$localVars = @{
    DOTNET_ROOT = $dotnetRoot
    DSU_LOCAL_ACCEPTANCE = '1'
    DSU_LOCAL_ACCEPTANCE_TEMP = $dl
    DSU_FIXTURE_PYTHON_EXE = $pyExe
    DSU_FIXTURE_PYTHON_PACKAGES = (Join-Path $stage 'pytest-pkgs')
    DSU_FIXTURE_PYTHON_VERSION = $pyVersion
    DSU_FIXTURE_JAVA_HOME = (Join-Path $stage 'jdk\jdk-21.0.11+10')
    DSU_FIXTURE_GRADLE_SOURCE = (Join-Path $stage 'gradle')
    DSU_FIXTURE_DART_ROOT = (Join-Path $stage 'dart\dart-sdk')
    DSU_FIXTURE_FLUTTER_ARCHIVE = (Join-Path $dl 'flutter_windows_3.44.9-stable.zip')
    DSU_FIXTURE_FLUTTER_ARM64_DART_ARCHIVE = $flutterArm64DartArchive
    DSU_FIXTURE_FLUTTER_ARM64_DART_SHA256 = $flutterArm64DartSha
    DSU_FIXTURE_ANDROID_PLATFORM_TOOLS = (Join-Path $stage 'platform-tools')
    DSU_FIXTURE_ANDROID_BUILD_SDK = $AndroidBuildSdk
}

Push-Location $vnextRoot
try {
    foreach ($k in $localVars.Keys) {
        $savedEnv[$k] = [Environment]::GetEnvironmentVariable($k, 'Process')
        [Environment]::SetEnvironmentVariable($k, $localVars[$k], 'Process')
    }

    if (-not $SkipBuild) {
        npm run build
        if ($LASTEXITCODE -ne 0) { throw 'TypeScript build failed' }
        & $DotnetExe build native/windows-job-runner/WindowsJobRunner.csproj --configuration Release
        if ($LASTEXITCODE -ne 0) { throw 'WindowsJobRunner build failed' }
        & $DotnetExe build tests/windows-appcontainer-fixture/WindowsAppContainerFixture.csproj --configuration Release
        if ($LASTEXITCODE -ne 0) { throw 'WindowsAppContainerFixture build failed' }
        & $DotnetExe build tests/windows-job-fixture/WindowsJobFixture.csproj --configuration Release
        if ($LASTEXITCODE -ne 0) { throw 'WindowsJobFixture build failed' }
    }

    & node tests/windows-runner-smoke.cjs
    if ($LASTEXITCODE -ne 0) { throw 'windows-runner-smoke failed' }

    & $DotnetExe run --project tests/windows-job-fixture/WindowsJobFixture.csproj --configuration Release --no-build
    if ($LASTEXITCODE -ne 0) { throw 'WindowsJobFixture failed' }

    $runnerExe = (Resolve-Path 'native/windows-job-runner/bin/Release/net8.0/WindowsJobRunner.exe').Path
    & node tests/windows-job-runner-smoke.cjs $runnerExe
    if ($LASTEXITCODE -ne 0) { throw 'windows-job-runner-smoke failed' }

    & node tests/android-platform-tools-contract.test.cjs
    if ($LASTEXITCODE -ne 0) { throw 'android-platform-tools-contract failed' }
    & node tests/android-apk-contract.test.cjs
    if ($LASTEXITCODE -ne 0) { throw 'android-apk-contract failed' }
    & node -r ts-node/register tests/unit/flutter-snapshot-contract.test.cjs
    if ($LASTEXITCODE -ne 0) { throw 'flutter-snapshot-contract failed' }
    & node -r ts-node/register tests/unit/flutter-project-profile.test.cjs
    if ($LASTEXITCODE -ne 0) { throw 'flutter-project-profile failed' }

    $smoke = (Resolve-Path 'tests/windows-offline-executor-smoke.cjs').Path
    & $DotnetExe run --project tests/windows-appcontainer-fixture/WindowsAppContainerFixture.csproj --configuration Release --no-build -- "$node" "$runnerExe" "$smoke" "$git"
    if ($LASTEXITCODE -ne 0) { throw 'WindowsAppContainerFixture failed' }

    & node tests/windows-local-arm64-job-acceptance.cjs "$runnerExe" "$git"
    if ($LASTEXITCODE -ne 0) { throw 'windows-local-arm64-job-acceptance failed' }

    Write-Host 'PHASE4_LOCAL_ARM64_ACCEPTANCE PASS'
} finally {
    Pop-Location
    foreach ($k in $savedEnv.Keys) {
        [Environment]::SetEnvironmentVariable($k, $savedEnv[$k], 'Process')
    }
}
