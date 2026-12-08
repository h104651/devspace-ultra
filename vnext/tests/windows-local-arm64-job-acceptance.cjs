// Explicit local Windows ARM64 Job-Object native toolchain acceptance.
// Distinct from AppContainer acceptance: runs via WindowsJobRunner.exe without AppContainer
// containment (appContainerSid = null) and with strict isolated environments so we can
// empirically verify ARM64 native toolchains blocked only by Windows Build 28000 \GLOBAL??
// restrictions inside zero-capability AppContainer (without weakening any ACLs).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
require('ts-node/register');

const { assertAuthorizedAcceptanceEnv } = require('./acceptance-environment.cjs');
const { peArchitecture, validatePlatformTools } = require('./android-platform-tools-contract.cjs');
const { inspectPreparedFlutterSnapshot, FLUTTER_SNAPSHOT_PIN } = require('../scripts/flutter-snapshot-contract');

function runJob(runnerExe, label, executable, args, cwd, env, verbatim = false, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const proc = spawn(runnerExe, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => { stdout += d.toString(); });
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.once('error', reject);
    proc.stdin.write(JSON.stringify({
      executable,
      args,
      cwd,
      verbatim,
      timeoutMs
    }) + '\n');
    proc.on('close', code => {
      resolve({ label, code, stdout, stderr, durationMs: Date.now() - startedAt });
    });
  });
}

function getUnusedPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function makeIsolatedEnv(offline, extra = {}) {
  const winDir = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const home = path.join(offline, 'cache', 'home');
  const temp = path.join(offline, 'temp');
  return {
    SystemRoot: winDir,
    WINDIR: winDir,
    COMSPEC: path.join(winDir, 'System32', 'cmd.exe'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    PROCESSOR_ARCHITECTURE: 'ARM64',
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    CI: 'true',
    FLUTTER_SUPPRESS_ANALYTICS: 'true',
    DART_SUPPRESS_ANALYTICS: 'true',
    NPM_CONFIG_OFFLINE: 'true',
    PIP_NO_INDEX: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    DOTNET_ROOT: process.env.DOTNET_ROOT || '',
    ...extra
  };
}

function rmrf(dir) {
  if (!fs.existsSync(dir)) return;
  const walk = cur => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      try { fs.chmodSync(full, 0o666); } catch {}
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(full);
    }
  };
  walk(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function unpackZipPowershell(archive, destination, tempDir) {
  fs.mkdirSync(destination, { recursive: true });
  const script = path.join(tempDir, 'unpack-' + crypto.randomBytes(6).toString('hex') + '.ps1');
  fs.writeFileSync(script, [
    'param([string]$Zip, [string]$Dest)',
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '[System.IO.Compression.ZipFile]::ExtractToDirectory($Zip, $Dest)',
    ''
  ].join('\n'));
  try {
    execFileSync('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, archive, destination], {
      stdio: 'pipe',
      timeout: 300000
    });
  } finally {
    fs.rmSync(script, { force: true });
  }
}

async function main() {
  const mode = assertAuthorizedAcceptanceEnv();
  assert.equal(mode, 'local-arm64', 'Job-Object local acceptance runs only in local-arm64 mode');
  assert.equal(process.arch, 'arm64', 'Native ARM64 Node process required');

  const [runnerExeArg, hostGitArg] = process.argv.slice(2);
  const runnerExe = path.resolve(runnerExeArg);
  const hostGit = path.resolve(hostGitArg);
  assert.ok(fs.existsSync(runnerExe), 'WindowsJobRunner.exe required');
  assert.ok(fs.existsSync(hostGit), 'Native ARM64 git.exe required');
  assert.equal(peArchitecture(fs.readFileSync(hostGit)), 'arm64');
  assert.equal(peArchitecture(fs.readFileSync(process.execPath)), 'arm64');

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsu-local-job-')));
  const reportItems = [];
  const recordItem = (id, status, detail = {}) => {
    reportItems.push({ id, scope: 'job-object-arm64', arch: process.arch, status, ...detail });
  };
  try {
    const offline = path.join(root, 'offline-context');
    const cache = path.join(offline, 'cache');
    const work = path.join(offline, 'work');
    const sdkRoot = path.join(offline, 'sdk');
    const toolsRoot = path.join(offline, 'tools');
    for (const dir of [
      offline, work, sdkRoot, path.join(sdkRoot, 'java'), toolsRoot, path.join(offline, 'temp'),
      cache, path.join(cache, 'home'), path.join(cache, 'gradle'), path.join(cache, 'pub')
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const winSys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const gitBin = path.dirname(hostGit);

    // 1. Git 2.54.0 ARM64 (Job-Object)
    {
      const gitRepo = path.join(work, 'git-job-repo');
      fs.mkdirSync(gitRepo);
      const env = makeIsolatedEnv(offline, { PATH: `${gitBin};${winSys32}` });
      for (const [label, args] of [
        ['GIT_VERSION', ['--version']],
        ['GIT_INIT', ['init', '-q', '-b', 'main', '--object-format=sha1', '--template=']],
        ['GIT_CONFIG_NAME', ['config', 'user.name', 'Acceptance Job']],
        ['GIT_CONFIG_EMAIL', ['config', 'user.email', 'acceptance@example.invalid']],
      ]) {
        const res = await runJob(runnerExe, label, hostGit, args, gitRepo, env);
        assert.equal(res.code, 0, `${label} failed: ${res.stderr}`);
      }
      fs.writeFileSync(path.join(gitRepo, 'sample.txt'), 'arm64-native-git\n');
      for (const [label, args] of [
        ['GIT_ADD', ['add', 'sample.txt']],
        ['GIT_COMMIT', ['commit', '-qm', 'initial arm64 commit']],
        ['GIT_BRANCH', ['branch', 'feat/job-arm64']],
        ['GIT_SWITCH', ['switch', '-q', 'feat/job-arm64']],
        ['GIT_STATUS', ['status', '--porcelain']],
        ['GIT_LOG', ['log', '--oneline', '-n', '1']],
      ]) {
        const res = await runJob(runnerExe, label, hostGit, args, gitRepo, env);
        assert.equal(res.code, 0, `${label} failed: ${res.stderr}`);
      }
      console.log('JOB_OBJECT_NATIVE_ARM64_GIT PASS');
      recordItem('job_arm64_git', 'PASS');
    }

    // 2. Java JDK 21.0.11 aarch64 + Gradle 9.9.3 Offline Build & Test
    const jdk = require('./windows-staged-java-fixture.cjs').stageJavaFixture(offline);
    {
      const unusedPort = await getUnusedPort();
      const gradleWork = path.join(work, 'gradle-job');
      fs.mkdirSync(gradleWork, { recursive: true });
      const gradle = require('./windows-staged-gradle-fixture.cjs').stageGradleFixture(offline, gradleWork, jdk, unusedPort);
      const gradleUserHome = path.join(cache, 'gradle');
      const gradleEnv = makeIsolatedEnv(offline, {
        JAVA_HOME: jdk.destination,
        GRADLE_USER_HOME: gradleUserHome,
        GRADLE_OPTS: '-Dorg.gradle.daemon=false',
        PATH: `${jdk.toolDirectory};${winSys32}`
      });
      const res = await runJob(
        runnerExe,
        'GRADLE_OFFLINE_TEST',
        path.join(winSys32, 'cmd.exe'),
        ['/d', '/s', '/v:off', '/c', `""${gradle.wrapper}" "--offline" "--no-daemon" "test""`],
        gradleWork,
        gradleEnv,
        true,
        180000
      );
      assert.equal(res.code, 0, `GRADLE_OFFLINE_TEST failed (${res.code}):\n${res.stdout}\n${res.stderr}`);
      const outJson = path.join(gradleWork, 'gradle-test-result.json');
      const generated = fs.readFileSync(outJson);
      gradle.verify(generated);
      console.log('JOB_OBJECT_NATIVE_ARM64_GRADLE PASS', jdk.java, 'sha256=' + sha256File(outJson));
      recordItem('job_arm64_gradle_jdk21', 'PASS', { sha256: sha256File(outJson), durationMs: res.durationMs });
    }

    // 3. Dart 3.11.5 ARM64 Native (version, pub get --offline, analyze, format)
    {
      const dart = require('./windows-staged-dart-fixture.cjs').stageDartFixture(offline, work);
      const dartEnv = makeIsolatedEnv(offline, {
        PUB_CACHE: path.join(cache, 'pub'),
        PATH: `${dart.toolDirectory};${winSys32}`
      });
      const ver = await runJob(runnerExe, 'DART_VERSION', dart.dart, ['--version'], dart.workdir, dartEnv);
      assert.equal(ver.code, 0, ver.stderr);
      assert.match(ver.stdout + ver.stderr, /windows_arm64/);

      const pub = await runJob(runnerExe, 'DART_PUB_GET_OFFLINE', dart.dart, ['pub', 'get', '--offline'], dart.workdir, dartEnv);
      assert.equal(pub.code, 0, pub.stderr);
      const lockPath = path.join(dart.workdir, 'pubspec.lock');
      const lock = dart.verifyPub(fs.readFileSync(lockPath));

      const analyze = await runJob(runnerExe, 'DART_ANALYZE', dart.dart, ['analyze', '--fatal-infos'], dart.workdir, dartEnv);
      assert.equal(analyze.code, 0, analyze.stdout + analyze.stderr);
      assert.match(analyze.stdout, /No issues found!/);

      const fmt = await runJob(runnerExe, 'DART_FORMAT', dart.dart, ['format', '--output=none', '--set-exit-if-changed', '.'], dart.workdir, dartEnv);
      assert.equal(fmt.code, 0, fmt.stdout + fmt.stderr);
      dart.verifyUnchanged(lock);
      console.log('JOB_OBJECT_NATIVE_ARM64_DART PASS', 'lockSha256=' + sha256File(lockPath));
      recordItem('job_arm64_dart', 'PASS', { lockSha256: sha256File(lockPath) });
    }

    // 4. Flutter 3.44.9 + Engine ARM64 Dart 3.12.2 (unpack, snapshot seal, version, offline pub get, analyze)
    {
      const tempRoot = process.env.DSU_LOCAL_ACCEPTANCE_TEMP;
      const flutterArchive = process.env.DSU_FIXTURE_FLUTTER_ARCHIVE;
      const armDartArchive = process.env.DSU_FIXTURE_FLUTTER_ARM64_DART_ARCHIVE;
      const armDartExpectedSha = (process.env.DSU_FIXTURE_FLUTTER_ARM64_DART_SHA256 || '').toLowerCase();
      assert.equal(sha256File(flutterArchive), FLUTTER_SNAPSHOT_PIN.x64ArchiveSha256);
      assert.equal(sha256File(armDartArchive), armDartExpectedSha);

      const flutterExtract = path.join(root, 'flutter-unpack');
      unpackZipPowershell(flutterArchive, flutterExtract, tempRoot);
      const flutterSdk = path.join(sdkRoot, 'flutter');
      fs.renameSync(path.join(flutterExtract, 'flutter'), flutterSdk);
      rmrf(flutterExtract);

      // Replace x64 cache with engine-matched ARM64 Dart 3.12.2 SDK
      const cacheDir = path.join(flutterSdk, 'bin', 'cache');
      const engineFile = path.join(flutterSdk, 'bin', 'internal', 'engine.version');
      assert.equal(fs.readFileSync(engineFile, 'utf8').trim(), FLUTTER_SNAPSHOT_PIN.engine);
      rmrf(cacheDir);
      fs.mkdirSync(cacheDir, { recursive: true });
      const armDartExtract = path.join(root, 'dart-arm64-unpack');
      unpackZipPowershell(armDartArchive, armDartExtract, tempRoot);
      fs.renameSync(path.join(armDartExtract, 'dart-sdk'), path.join(cacheDir, 'dart-sdk'));
      rmrf(armDartExtract);
      const flutterDart = path.join(cacheDir, 'dart-sdk', 'bin', 'dart.exe');
      assert.equal(peArchitecture(fs.readFileSync(flutterDart)), 'arm64');
      assert.equal(fs.readFileSync(path.join(cacheDir, 'dart-sdk', 'version'), 'utf8').trim(), FLUTTER_SNAPSHOT_PIN.dart);
      fs.writeFileSync(path.join(cacheDir, 'engine-dart-sdk.stamp'), FLUTTER_SNAPSHOT_PIN.engine + '\n', 'ascii');
      rmrf(path.join(flutterSdk, 'packages', 'flutter_tools', '.dart_tool'));
      for (const stale of ['flutter_tools.snapshot', 'flutter_tools.stamp']) {
        fs.rmSync(path.join(cacheDir, stale), { force: true });
      }

      const bootstrapHome = path.join(root, 'flutter-bootstrap-home');
      const bootstrapTemp = path.join(bootstrapHome, 'temp');
      const toolPubCache = path.join(flutterSdk, 'tool-pub-cache');
      fs.mkdirSync(bootstrapTemp, { recursive: true });
      fs.mkdirSync(toolPubCache, { recursive: true });

      const flutterBat = path.join(flutterSdk, 'bin', 'flutter.bat');
      const bootstrapEnv = makeIsolatedEnv(offline, {
        HOME: bootstrapHome, USERPROFILE: bootstrapHome, APPDATA: bootstrapHome, LOCALAPPDATA: bootstrapHome,
        TEMP: bootstrapTemp, TMP: bootstrapTemp, PUB_CACHE: toolPubCache,
        FLUTTER_ROOT: flutterSdk,
        PATH: `${gitBin};${path.join(winSys32)};${path.join(winSys32, 'WindowsPowerShell', 'v1.0')}`
      });
      execFileSync(path.join(winSys32, 'cmd.exe'), ['/d', '/s', '/v:off', '/c', `""${flutterBat}" --no-version-check --suppress-analytics --version --machine"`], {
        cwd: flutterSdk, env: bootstrapEnv, stdio: 'pipe', timeout: 300000, windowsVerbatimArguments: true
      });
      execFileSync(path.join(winSys32, 'cmd.exe'), ['/d', '/s', '/v:off', '/c', `""${flutterBat}" --no-version-check --suppress-analytics precache --universal"`], {
        cwd: flutterSdk, env: bootstrapEnv, stdio: 'pipe', timeout: 300000, windowsVerbatimArguments: true
      });

      const flutterWork = path.join(work, 'flutter-fixture');
      fs.mkdirSync(path.join(flutterWork, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(flutterWork, 'test'), { recursive: true });
      fs.writeFileSync(path.join(flutterWork, 'pubspec.yaml'),
        "name: dsu_flutter_fixture\nversion: 1.0.0\npublish_to: none\nenvironment:\n  sdk: '>=3.12.0 <4.0.0'\ndependencies:\n  flutter:\n    sdk: flutter\ndev_dependencies:\n  flutter_test:\n    sdk: flutter\n");
      fs.writeFileSync(path.join(flutterWork, 'lib', 'fixture.dart'),
        "import 'package:flutter/widgets.dart';\n\nclass FixtureBox extends StatelessWidget {\n  const FixtureBox({super.key, required this.label});\n  final String label;\n  @override\n  Widget build(BuildContext context) => Center(child: Text(label, textDirection: TextDirection.ltr));\n}\n");
      fs.writeFileSync(path.join(flutterWork, 'test', 'widget_test.dart'),
        "import 'package:flutter_test/flutter_test.dart';\nimport 'package:dsu_flutter_fixture/fixture.dart';\n\nvoid main() {\n  testWidgets('renders FixtureBox label', (WidgetTester tester) async {\n    await tester.pumpWidget(const FixtureBox(label: 'arm64-native'));\n    expect(find.text('arm64-native'), findsOneWidget);\n  });\n  test('pure arithmetic sanity check', () {\n    expect(17 + 25, equals(42));\n  });\n}\n");
      const projectPubCache = path.join(cache, 'pub');
      execFileSync(path.join(winSys32, 'cmd.exe'), ['/d', '/s', '/v:off', '/c', `""${flutterBat}" --no-version-check --suppress-analytics pub get"`], {
        cwd: flutterWork, env: { ...bootstrapEnv, PUB_CACHE: projectPubCache }, stdio: 'pipe', timeout: 300000, windowsVerbatimArguments: true
      });
      fs.rmSync(path.join(flutterWork, 'pubspec.lock'), { force: true });
      rmrf(path.join(flutterWork, '.dart_tool'));

      const plan = inspectPreparedFlutterSnapshot(offline, 'arm64');
      assert.equal(Object.keys(plan.seal).length, 8);
      const testerExe = path.join(cacheDir, 'artifacts', 'engine', 'windows-arm64', 'flutter_tester.exe');
      assert.equal(peArchitecture(fs.readFileSync(testerExe)), 'arm64');

      const flutterJobEnv = makeIsolatedEnv(offline, {
        PUB_CACHE: projectPubCache,
        FLUTTER_ROOT: flutterSdk,
        PATH: `${gitBin};${path.dirname(flutterDart)};${winSys32}`
      });
      const snapPkgCfg = path.join(flutterSdk, 'packages', 'flutter_tools', '.dart_tool', 'package_config.json');
      const snapFile = path.join(cacheDir, 'flutter_tools.snapshot');

      const snapVer = await runJob(runnerExe, 'FLUTTER_SNAPSHOT_VERSION', plan.executable, plan.args, flutterWork, flutterJobEnv);
      assert.equal(snapVer.code, 0, snapVer.stderr);
      const parsedVer = JSON.parse(snapVer.stdout);
      assert.equal(parsedVer.flutterVersion, FLUTTER_SNAPSHOT_PIN.flutter);
      assert.equal(parsedVer.dartSdkVersion, FLUTTER_SNAPSHOT_PIN.dart);
      assert.equal(parsedVer.engineRevision, FLUTTER_SNAPSHOT_PIN.engine);

      const snapPub = await runJob(
        runnerExe,
        'FLUTTER_PUB_GET_OFFLINE',
        flutterDart,
        [`--packages=${snapPkgCfg}`, snapFile, '--no-version-check', '--suppress-analytics', 'pub', 'get', '--offline'],
        flutterWork,
        flutterJobEnv
      );
      assert.equal(snapPub.code, 0, snapPub.stderr);
      assert.ok(fs.existsSync(path.join(flutterWork, 'pubspec.lock')));
      assert.ok(fs.existsSync(path.join(flutterWork, '.dart_tool', 'package_config.json')));

      const snapAnalyze = await runJob(
        runnerExe,
        'FLUTTER_ANALYZE',
        flutterDart,
        [`--packages=${snapPkgCfg}`, snapFile, '--no-version-check', '--suppress-analytics', 'analyze', '--no-pub', '--fatal-infos'],
        flutterWork,
        flutterJobEnv
      );
      assert.equal(snapAnalyze.code, 0, snapAnalyze.stdout + snapAnalyze.stderr);
      assert.match(snapAnalyze.stdout, /No issues found!/);
      console.log('JOB_OBJECT_NATIVE_ARM64_FLUTTER PASS', parsedVer.flutterVersion, parsedVer.dartSdkVersion, 'tester=arm64');
      recordItem('job_arm64_flutter_version_pub_analyze', 'PASS', {
        flutterVersion: parsedVer.flutterVersion,
        dartSdkVersion: parsedVer.dartSdkVersion,
        testerArch: 'arm64'
      });

      // Real Flutter Test (flutter_tester.exe ARM64 0xaa64 + frontend_server + widget_test.dart)
      const flutterTestJsonPath = path.join(flutterWork, 'flutter-test-report.json');
      const snapTest = await runJob(
        runnerExe,
        'FLUTTER_TEST',
        flutterDart,
        [`--packages=${snapPkgCfg}`, snapFile, '--no-version-check', '--suppress-analytics', 'test', '--no-pub', '--file-reporter=json:' + flutterTestJsonPath],
        flutterWork,
        flutterJobEnv,
        false,
        180000
      );
      assert.equal(snapTest.code, 0, `FLUTTER_TEST failed:\n${snapTest.stdout}\n${snapTest.stderr}`);
      assert.ok(fs.existsSync(flutterTestJsonPath), 'Missing Flutter JSON test report');
      const rawJsonReport = fs.readFileSync(flutterTestJsonPath, 'utf8');
      const events = rawJsonReport.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      const testsById = new Map();
      for (const ev of events) {
        if (ev.type === 'testStart' && ev.test) testsById.set(ev.test.id, ev.test);
      }
      const realTestDones = events.filter(ev => ev.type === 'testDone' && ev.hidden === false);
      const passedTests = realTestDones.filter(ev => ev.result === 'success' && !ev.skipped).length;
      const failedTests = realTestDones.filter(ev => ev.result !== 'success').length;
      const skippedTests = realTestDones.filter(ev => ev.skipped).length;
      const doneEvent = events.find(ev => ev.type === 'done');
      assert.equal(doneEvent?.success, true, 'Flutter test done event must report success=true');
      assert.equal(realTestDones.length, 2, 'Expected 2 non-hidden Flutter tests');
      assert.equal(passedTests, 2);
      assert.equal(failedTests, 0);
      const testReportSha = sha256File(flutterTestJsonPath);
      const flutterTestSummary = {
        schemaVersion: 1,
        arch: 'arm64',
        flutterTesterArch: 'arm64',
        totalTests: realTestDones.length,
        passedTests,
        failedTests,
        skippedTests,
        wallDurationMs: snapTest.durationMs,
        protocolDurationMs: doneEvent.time,
        reportSha256: testReportSha,
        testNames: realTestDones.map(ev => testsById.get(ev.testID)?.name || String(ev.testID))
      };
      if (process.env.DSU_PHASE4_REPORT_DIR && fs.existsSync(process.env.DSU_PHASE4_REPORT_DIR)) {
        fs.writeFileSync(path.join(process.env.DSU_PHASE4_REPORT_DIR, 'flutter-test-report.ndjson'), rawJsonReport);
        fs.writeFileSync(path.join(process.env.DSU_PHASE4_REPORT_DIR, 'flutter-test-raw.log'),
          `=== FLUTTER TEST RAW LOG (exit=${snapTest.code}, wallDurationMs=${snapTest.durationMs}) ===\n${snapTest.stdout}${snapTest.stderr ? '\n[STDERR]\n' + snapTest.stderr : ''}`);
        fs.writeFileSync(path.join(process.env.DSU_PHASE4_REPORT_DIR, 'flutter-test-summary.json'),
          JSON.stringify(flutterTestSummary, null, 2) + '\n');
      }
      console.log('JOB_OBJECT_NATIVE_ARM64_FLUTTER_TEST PASS', JSON.stringify(flutterTestSummary));
      recordItem('job_arm64_flutter_test', 'PASS', flutterTestSummary);
    }

    // 5. Android Platform-Tools 37.0.3 + Build-Tools 36.0.0 PE checks + ARM64 javac/D8/jar compilation
    {
      const ptDir = process.env.DSU_FIXTURE_ANDROID_PLATFORM_TOOLS;
      const ptCheck = validatePlatformTools(
        fs.readFileSync(path.join(ptDir, 'source.properties'), 'utf8'),
        {
          'adb.exe': fs.readFileSync(path.join(ptDir, 'adb.exe')),
          'AdbWinApi.dll': fs.readFileSync(path.join(ptDir, 'AdbWinApi.dll')),
          'AdbWinUsbApi.dll': fs.readFileSync(path.join(ptDir, 'AdbWinUsbApi.dll'))
        },
        'arm64'
      );
      assert.equal(ptCheck.status, 'blocked-architecture-mismatch');
      assert.equal(ptCheck.architecture, 'x86');
      assert.equal(ptCheck.version, '37.0.3');

      const buildSdk = process.env.DSU_FIXTURE_ANDROID_BUILD_SDK;
      const buildTools = path.join(buildSdk, 'build-tools', '36.0.0');
      const androidJar = path.join(buildSdk, 'platforms', 'android-36', 'android.jar');
      const d8Jar = path.join(buildTools, 'lib', 'd8.jar');
      const aapt2 = path.join(buildTools, 'aapt2.exe');
      assert.equal(peArchitecture(fs.readFileSync(aapt2)), 'x64');

      const apkWork = path.join(work, 'android-partial-arm64');
      fs.mkdirSync(path.join(apkWork, 'classes'), { recursive: true });
      fs.mkdirSync(path.join(apkWork, 'dex'), { recursive: true });
      fs.writeFileSync(path.join(apkWork, 'MainActivity.java'),
        'package org.devspace.fixture;\npublic class MainActivity extends android.app.Activity { public int result() { return 17 + 25; } }\n');

      const androidEnv = makeIsolatedEnv(offline, { PATH: `${jdk.toolDirectory};${winSys32}` });
      const javac = path.join(jdk.toolDirectory, 'javac.exe');
      const jar = path.join(jdk.toolDirectory, 'jar.exe');
      const rJavac = await runJob(runnerExe, 'ANDROID_JAVAC', javac, ['--release', '8', '-classpath', androidJar, '-d', 'classes', 'MainActivity.java'], apkWork, androidEnv);
      assert.equal(rJavac.code, 0, rJavac.stderr);
      const clsFile = path.join(apkWork, 'classes', 'org', 'devspace', 'fixture', 'MainActivity.class');
      assert.equal(fs.readFileSync(clsFile).readUInt32BE(0), 0xcafebabe);

      const rD8 = await runJob(runnerExe, 'ANDROID_D8', jdk.java, ['-cp', d8Jar, 'com.android.tools.r8.D8', '--debug', '--min-api', '23', '--lib', androidJar, '--output', 'dex', clsFile], apkWork, androidEnv);
      assert.equal(rD8.code, 0, rD8.stderr);
      const dexFile = path.join(apkWork, 'dex', 'classes.dex');
      assert.match(fs.readFileSync(dexFile).subarray(0, 8).toString('latin1'), /^dex\n0[0-9]{2}\x00$/);

      const rJar = await runJob(runnerExe, 'ANDROID_JAR', jar, ['--create', '--file', 'classes-unsigned.jar', '--no-manifest', '-C', 'dex', 'classes.dex'], apkWork, androidEnv);
      assert.equal(rJar.code, 0, rJar.stderr);
      const jarOut = path.join(apkWork, 'classes-unsigned.jar');
      console.log('JOB_OBJECT_NATIVE_ARM64_ANDROID_JAVAC_D8_JAR PASS', 'dexSha256=' + sha256File(dexFile), 'jarSha256=' + sha256File(jarOut));
      recordItem('job_arm64_android_javac_d8_jar', 'PASS', { dexSha256: sha256File(dexFile), jarSha256: sha256File(jarOut) });
      const aapt2Arch = peArchitecture(fs.readFileSync(aapt2));
      recordItem('job_arm64_android_platform_tools_adb', 'BLOCKED', {
        reason: 'blocked-architecture-mismatch',
        binaryArch: ptCheck.architecture,
        version: ptCheck.version,
        requiredArch: 'arm64'
      });
      recordItem('job_arm64_android_build_tools_aapt2', 'BLOCKED', {
        reason: 'blocked-architecture-mismatch',
        binaryArch: aapt2Arch,
        version: '36.0.0',
        requiredArch: 'arm64'
      });
      console.log('BLOCKED_ANDROID_PE_SUMMARY', JSON.stringify({
        platformToolsAdb: ptCheck.architecture,
        platformToolsVersion: ptCheck.version,
        aapt2: aapt2Arch,
        required: 'arm64'
      }));
    }

    const counts = {
      PASS: reportItems.filter(i => i.status === 'PASS').length,
      FAIL: reportItems.filter(i => i.status === 'FAIL').length,
      BLOCKED: reportItems.filter(i => i.status === 'BLOCKED').length
    };
    const overallStatus = counts.FAIL > 0 ? 'FAIL' : counts.BLOCKED > 0 ? 'BLOCKED' : 'PASS';
    const summary = {
      schemaVersion: 1,
      runId: process.env.DSU_PHASE4_RUN_ID,
      scope: 'job-object-arm64',
      arch: process.arch,
      overallStatus,
      counts,
      items: reportItems
    };
    if (process.env.DSU_PHASE4_REPORT_DIR && fs.existsSync(process.env.DSU_PHASE4_REPORT_DIR)) {
      fs.writeFileSync(path.join(process.env.DSU_PHASE4_REPORT_DIR, 'job-object-acceptance-report.json'), JSON.stringify(summary, null, 2) + '\n',{flag:'wx'});
    }
    console.log('JOB_OBJECT_NATIVE_ARM64_SUMMARY', JSON.stringify(summary));
    console.log('PHASE4_JOB_OBJECT_NATIVE_ARM64_ACCEPTANCE', overallStatus);
  } finally {
    rmrf(root);
  }
}

main().catch(err => {
  console.error('PHASE4_JOB_OBJECT_NATIVE_ARM64_ACCEPTANCE FAIL', err);
  process.exitCode = 1;
});
