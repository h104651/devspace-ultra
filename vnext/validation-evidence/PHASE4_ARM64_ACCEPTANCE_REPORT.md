# DevSpace Ultra vNext — Phase 4 Windows ARM64 Native Acceptance & Fix Report

## 1. Reference Baseline & Validation Branch

- Repository: `h104651/devspace-ultra`
- Source baseline branch / commit: `batch/pr28-phase4-7` @ `4843f3d7fc99211d96c868f723eefe7b6b6cc1ab`
- Target validation branch: `validation/pr28-phase4-arm64` (created in isolated worktree `phase4_native_acceptance`)
- Host environment tested: Windows 11 Build `28000` ARM64 (`PROCESSOR_ARCHITECTURE=ARM64`), native ARM64 Node.js `v22.23.2`

## 2. Consolidated Test Results Summary

| Check / Suite | Command | Result | Scope & Evidence Log |
| --- | --- | --- | --- |
| `vnext` TypeScript build | `npm run build` (`tsc`) | **PASS** (exit 0) | Compiled clean in `vnext/`; only real output diff in `dist/local-agent/task-executor.js` (`logs/vnext-build.txt`) |
| `vnext` Full Unit / Integration / Security Regression | `npm test` (`ts-node tests/run-all-tests.ts`) | **PASS** (`765 passed, 0 failed`) | Covers Auth, Scopes, State, Redactor, PathSanitizer, Artifacts, OfflineRunnerPlan (25), WorkflowGate (57), Issue #29 & #31, Cloudflare DO/R2, Security (`logs/vnext-npm-test.txt`) |
| Issue #29 Windows Regression | `node -r ts-node/register tests/run-issue29-windows-tests.ts` | **PASS** (`57 passed, 0 failed`) | Windows Service standardization + Connection Lifecycle Fencing + Service Daemon IPC (`logs/vnext-issue29-windows.txt`) |
| Issue #31 Windows Regression | `node -r ts-node/register tests/run-issue31-windows-tests.ts` | **PASS** (`24 passed, 0 failed`) | Boot/Process identity + Gateway DO recovery + Local recovery & native shutdown watcher (`logs/vnext-issue31-windows.txt`) |
| Full Phase 4 Local ARM64 Native Acceptance (`run-phase4-local-acceptance.ps1`) | `pwsh -NoProfile -ExecutionPolicy Bypass -File vnext/scripts/windows/run-phase4-local-acceptance.ps1 -StagingRoot <scratch>` | **PASS** (exit 0; `PHASE4_LOCAL_ARM64_ACCEPTANCE PASS`) | .NET 8 builds (`0 warnings, 0 errors`), smoke/job cancellation (`arm64`), 4 pure contracts, `WindowsAppContainerFixture` (`10/10`), MCP→Agent AppContainer runs, and Job-Object native ARM64 runs (`logs/phase4-local-arm64-acceptance.txt`) |
| Root `verify:ultra` (`npm test` at repo root) | `npm test` (repo root) | **FAIL / Not Provisioned** (exit 1) | `ERR_MODULE_NOT_FOUND: '@modelcontextprotocol/ext-apps'`; Phase 4 CI operates strictly in `vnext/` (`npm ci` was not run at repo root) (`logs/root-npm-test.txt`) |

## 3. Toolchain Versions & Observed PE Architectures

Recorded directly in `logs/toolchain-pe-inventory.txt` & `logs/phase4-local-arm64-acceptance.txt`:

| Component | Version | PE Machine Architecture | File SHA-256 / Staging Note |
| --- | --- | --- | --- |
| Node.js (`node.exe`) | `v22.23.2` | `arm64 (0xaa64)` | `97cce5301a815d2dce07ac5bfd1e6039eae88185ec1d10ae4f8cb712f1732878` (bundled `npm` `10.9.8`) |
| .NET 8 SDK (`dotnet.exe`) | `8.0.428` (`win-arm64`) | `arm64 (0xaa64)` | `21c8d98acaa9251eb44fd03491491ef3846d0d255f94a8390e13e981b870fb55` |
| `WindowsJobRunner.exe` | `.NET 8.0` Release | `arm64 (0xaa64)` | `0570a29579260e941edb0dc5b63fc5d14e9151404ea4cf65dd3c231fc3016b62` |
| Git for Windows (`clangarm64/bin/git.exe`) | `2.54.0.windows.1` | `arm64 (0xaa64)` | `074647aecd1818ff50535751ee0361a80a6afb0f7311d57d9c9467e95931d94c` |
| Microsoft OpenJDK 21 (`java.exe` / `javac.exe`) | `21.0.11+10-LTS` | `arm64 (0xaa64)` | `java.exe`: `d8f09a8857080fd47b585abbd59c4241f72d189bf3ec634eaf43532edbd866e9`<br>`javac.exe`: `21cae4d133bbb118c71b2d65d1b7054f714414418c4d1748fc58cc4389c78a26` |
| Gradle Wrapper / Distribution | `9.9.3` | Pure JVM / Batch | Zip SHA-256: `4f2135b741f272acc88c168a52202a0a63fceee0cd61ee753da79694cd2b1e4b`; Wrapper JAR: `621008afc4f5d59357fcf06ffa644dd5aade5e091bdc363742710445f73cdaf8` |
| Python (`python.exe`) + `pytest` | `3.13.17` (`win-arm64`), `pytest 8.4.2` | `arm64 (0xaa64)` | `python.exe`: `46851212e3a4fc1846086dc9c7be10aeb156320b1f68dfbd86eafa56a4b0d8b4` |
| Dart SDK (`dart.exe`) | `3.11.5` (`windows_arm64`) | `arm64 (0xaa64)` | `7d3cb330a97afe6e45618b1ca7f509dd48a0d994f84f99cc5a90d945a6d140ce` |
| Flutter SDK + Engine ARM64 Dart | Flutter `3.44.9` (`6b182d2...`), Engine `5a2a6a4...`, Dart `3.12.2` | `dart.exe`: `arm64 (0xaa64)`<br>`flutter_tester.exe`: `arm64 (0xaa64)` | Flutter base archive `flutter_windows_3.44.9-stable.zip`: `8ef1107d...`; ARM64 Dart archive: `1f71c2f8...` |
| Android Platform-Tools (`37.0.3`) | `37.0.3` (ADB `1.0.41-16887417`) | **`x86 (0x014c)`** (`adb.exe`, `AdbWinApi.dll`, `AdbWinUsbApi.dll`) | Zip `platform-tools_r37.0.3-win.zip`: `89d108360a3bf2924d3bea837239edaccc22fd6ff5befd3787c4348a9fe4f09d` (no ARM64 Windows ADB binary released) |
| Android Build-Tools `36.0.0` / Platform `36` | `36.0.0` / API `36` | **`aapt2.exe`: `x64 (0x8664)`**<br>`libLLVM_android.dll`: `x86 (0x014c)` | `aapt2.exe`: `babf3122...`; `d8.jar` + `android.jar` are architecture-neutral Java bytecode |

## 4. Acceptance Matrix (PASS / FAIL / BLOCKED)

| Scope Item | Contract / Static | Strict AppContainer (`local-arm64`, no `\GLOBAL??` lease) | Job-Object Native ARM64 (`WindowsJobRunner.exe`, `appContainerSid=null`) | Status Summary |
| --- | --- | --- | --- | --- |
| TypeScript Build + `vnext` Regression (Unit/Integration/Sec/Issue29/31) | **PASS** | N/A | **PASS** (`765/765`, `57/57`, `24/24`) | **PASS** (after fixes) |
| Node.js `v22.23.2` + `npm ci --offline` + `npm test` + `npm build` (via Gateway→Agent→AppContainer→Spool) | **PASS** | **PASS** (`exitCode=0`, SHA-256 verified) | N/A | **PASS** (after dual npmrc fix) |
| Python `3.13.17` ARM64 + `pytest 8.4.2` (via Gateway→Agent→AppContainer→Spool) | **PASS** | **PASS** (`exitCode=0`, SHA-256 verified) | N/A | **PASS** |
| Java OpenJDK `21.0.11` `aarch64` (`java_version` + SDK write denial) | **PASS** | **PASS** (`exitCode=0`, `JDK_WRITE_DENIED`) | **PASS** | **PASS** (after `DOTNET_ROOT` job-runner fix) |
| Protected Artifact Spool, SHA-256, Writer Fence Quarantine, Process Tree Drain | **PASS** | **PASS** (`KillOnClose`, `TimeoutTreeTermination`, `StaleOutputDenied`, `Quarantine`) | **PASS** | **PASS** |
| AppContainer IPC (`stdio` via inherited OS FDs, `\\.\pipe\LOCAL\*`, same-sandbox `127.0.0.1`, host loopback refusal) | N/A | **PASS** (`stdio:ok`, `pipe:ok`, `tcp:ok`, `host:ETIMEDOUT`) | N/A | **PASS** (after `libuv` inherited-FD fix) |
| AppContainer `node_modules` / `libuv` `stdio: 'pipe'` & `fs.realpathSync('.')` | N/A | **BLOCKED** by OS (`\\?\pipe\uv\*` EACCES deadlock; `\GLOBAL??` EPERM) | **PASS** | **BLOCKED in strict AppContainer** (OS restriction) |
| Git `2.54.0` ARM64 (`clangarm64`) — `git --version` | **PASS** | **PASS** (`git --version`) | **PASS** | **PASS** (after `GIT_CONFIG_GLOBAL=/dev/null` fix) |
| Git `2.54.0` ARM64 working-tree ops (`git_read`, `git_write`, `git_network`) | **PASS** | **BLOCKED** without `\GLOBAL??` `FixtureDosPathLease` (`Permission denied` reading cwd) | **PASS** (`init`, `add`, `commit`, `branch`, `switch`, `status`, `log`) | **PASS in JobObject / BLOCKED in strict AC** |
| Gradle `9.9.3` + JDK `21` Offline Build & Test | **PASS** | **BLOCKED** without `\GLOBAL??` lease (`File.createTempFile` / `toRealPath` AccessDenied) | **PASS** (`Phase4Fixture.class` `0xcafebabe`, `gradle-test-result.json` sha256 verified) | **PASS in JobObject / BLOCKED in strict AC** (after Java string-escape fix) |
| Dart `3.11.5` ARM64 (`pub get --offline`, `analyze`, `format`) | **PASS** | `dart --version` **PASS**; `pub`/`analyze` **BLOCKED** (`_Platform.resolvedExecutable` crash without `\GLOBAL??`) | **PASS** (`pub get --offline`, `analyze --fatal-infos`, `format`) | **PASS in JobObject / BLOCKED in strict AC** |
| Flutter `3.44.9` + Engine ARM64 Dart `3.12.2` (`snapshot`, `pub get --offline`, `analyze`) | **PASS** (`11/11` incl. asset-only pub pkg) | **BLOCKED** without `\GLOBAL??` lease (`OS error 5` canonicalizing `flutter_tools.snapshot`); writer fence properly quarantined | **PASS** (`--version --machine`, `pub get --offline`, `analyze --fatal-infos`, `flutter_tester.exe` PE `0xaa64`) | **PASS in JobObject / BLOCKED in strict AC** (after contract + `PATHEXT` + license unpack fixes) |
| Flutter Test IPC Compatibility | **BLOCKED** (`FLUTTER_TEST_LOOPBACK_TRANSPORT_BLOCKED`) | **BLOCKED** by policy (`flutter-project-profile.ts`) + Dart `\GLOBAL??` canonicalization | Empirically observed `flutter test` with ARM64 `flutter_tester.exe` (0xaa64) passes natively (`12.1s`, HTTP/WS localhost harness + `frontend_server`) | **BLOCKED by design in AppContainer** |
| Android Platform-Tools `37.0.3` (`adb`) | **PASS** (`19/19` contract tests) | **BLOCKED** (`blocked-architecture-mismatch`: `x86` `0x014c` on `arm64`) | **BLOCKED** (only `x86` binaries in Google archive) | **BLOCKED (upstream no ARM64 binary)** |
| Android Build-Tools `36.0.0` / API `36` (`aapt2`, `javac`, `D8`, APK) | **PASS** (`13/13` contract tests) | **BLOCKED** at `aapt2.exe` (`x64` `0x8664` vs `arm64`) | `javac` (`0xaa64`) + `D8` + `jar` **PASS** (`classes.dex` + JAR sha256 verified); `aapt2` **BLOCKED** (`x64`) | **Partial PASS (`javac`/`D8`) / BLOCKED (`aapt2` x64)** |

## 5. Root Causes Discovered & Fixed

1. **`offline-runner-plan.test.ts` & `Program.cs` (`GIT_CONFIG_GLOBAL`)**:
   - **Root Cause**: Tests used `os.devNull` (`\\.\nul` on Windows) and `Program.cs` used `"NUL"` for `GIT_CONFIG_GLOBAL`. Git for Windows `2.54.0` (`clangarm64`) rejects `\\.\nul` and `"NUL"` with `fatal: unable to access ...: Invalid argument`.
   - **Fix**: Switched to `'/dev/null'` in `vnext/tests/unit/offline-runner-plan.test.ts`, `vnext/native/windows-job-runner/Program.cs`, and `vnext/tests/windows-appcontainer-fixture/FlutterHostedPreparation.cs`.
2. **`workflow-deployment-gate.test.ts` (CRLF line-ending failure on Windows)**:
   - **Root Cause**: `content.split('\n')` retained trailing `\r` under `core.autocrlf=true`, failing regex anchors in `.github/workflows/vnext-ci.yml` validation.
   - **Fix**: Updated `split('\n')` to `split(/\r?\n/)`.
3. **`.github/workflows/vnext-ci.yml` (Dart checksum URL & Android Platform-Tools archive filename)**:
   - **Root Cause**: Dart GCS hosts `.sha256sum` (not `.sha256`, which returns 404); Google Android `repository2-1.xml` names Platform-Tools `platform-tools_r37.0.3-win.zip` (not `-windows.zip`).
   - **Fix**: Updated `.github/workflows/vnext-ci.yml` lines 277 and 328/335/336.
4. **`android-platform-tools-contract.cjs` & `windows-staged-android-fixture.cjs` (`0x014c` x86 crash on real 37.0.3)**:
   - **Root Cause**: Real `platform-tools_r37.0.3-win.zip` ships `x86` (`0x014c`) binaries; `peArchitecture()` threw `ANDROID_PE_MACHINE_UNSUPPORTED` instead of classifying `blocked-architecture-mismatch`, and `windows-staged-android-fixture.cjs` falsely asserted `process.arch === 'arm64'`.
   - **Fix**: Added `detectPeArchitecture()` supporting `0x014c`/`0x8664`/`0xaa64` in `validatePlatformTools()`, added 4 contract tests (`19` total), and removed the incorrect assertion.
5. **`windows-appcontainer-fixture/FlutterHostedPreparation.cs` (ARM64 Dart zip extraction failure)**:
   - **Root Cause**: `dart-sdk-windows-arm64.zip` contains a top-level root entry `LICENSE.dart_sdk_archive.md` lacking the `dart-sdk/` prefix, causing `Unpack()` to reject the archive.
   - **Fix**: Passed `skipExactEntries: new[] { "LICENSE.dart_sdk_archive.md" }` with strict bounds/no-path-separator/no-reparse validation.
6. **`vnext/scripts/flutter-snapshot-contract.ts` (`package_config.json` validation crash on asset-only pub deps)**:
   - **Root Cause**: `flutter_template_images-5.0.0` in Flutter's `tool-pub-cache` declares `packageUri: "lib/"` in `package_config.json` without creating `lib/` on disk, causing `directFlutterDirectory()` to throw `ENOENT`.
   - **Fix**: Verified lexical containment inside `packageRoot` and checked any existing component under `packageRoot` (including broken symlinks) with `directFlutterDirectory`, allowing non-existent optional `packageUri` leaf directories; added regression unit test (`11/11`).
7. **`vnext/native/windows-job-runner/Program.cs` (`PATHEXT` missing from `StagedEnvironment`)**:
   - **Root Cause**: `StagedEnvironment()` omitted `PATHEXT=.COM;.EXE;.BAT;.CMD`, causing Dart `package:process`'s `getExecutablePath()` inside `flutter_tools.snapshot` to throw `Null check operator used on a null value`.
   - **Fix**: Added `["PATHEXT"]=".COM;.EXE;.BAT;.CMD"` to `StagedEnvironment()`.
8. **`vnext/tests/windows-staged-npm-ci-fixture.cjs` (npm 10.9.8 double-loading config)**:
   - **Root Cause**: `NPM_CONFIG_USERCONFIG` and `NPM_CONFIG_GLOBALCONFIG` pointed to the identical `fixture-empty-npmrc` file, causing `npm ci --offline` to abort (`double-loading config ... as "global", previously loaded as "user"`).
   - **Fix**: Split into distinct empty files `fixture-user-npmrc` and `fixture-global-npmrc`.
9. **`vnext/tests/windows-staged-gradle-fixture.cjs` (`Phase4Fixture.java` invalid Java syntax)**:
   - **Root Cause**: Single-quoted JS string literal `'..."{\"schemaVersion\":1,...}"...'` dropped the backslashes before emitting `Phase4Fixture.java`, causing `:compileJava` to fail with 12 syntax errors whenever javac ran.
   - **Fix**: Escaped backslashes properly (`\\"`) in `windows-staged-gradle-fixture.cjs`, verified with full Gradle 9.9.3 + OpenJDK 21 ARM64 build/test.
10. **`vnext/tests/windows-staged-ipc-probe.cjs` (`libuv` `stdio: 'pipe'` deadlock inside AppContainer)**:
    - **Root Cause**: Inside a strict Windows AppContainer, Node `child_process.spawn(..., { stdio: 'pipe' })` calls `libuv`'s `CreateNamedPipeW("\\\\?\\pipe\\uv\\...")`, receives `ERROR_ACCESS_DENIED`, and retries in an infinite loop/deadlock.
    - **Fix**: Switched child spawning in `windows-staged-ipc-probe.cjs` to explicit OS-inherited file handles opened inside the writable workspace cwd, genuinely verifying `stdio`, `\\.\pipe\LOCAL\*`, same-sandbox `127.0.0.1`, and host loopback denial (`ETIMEDOUT`).
11. **`vnext/src/local-agent/task-executor.ts` (`DOTNET_ROOT` propagation to `.NET 8` job runner)**:
    - **Root Cause**: `TaskExecutor`'s minimal environment stripped `DOTNET_ROOT`, preventing the `.NET 8` native apphost `WindowsJobRunner.exe` from starting when `.NET 8` is staged via `DOTNET_ROOT` rather than globally installed.
    - **Fix**: Forwarded `process.env.DOTNET_ROOT` in `spawnEnv` **only** when `useJobRunner === true` (and `WindowsJobRunner` builds an isolated child block without leaking it).
12. **Independent Local Acceptance Entry Point (`AcceptanceEnvironment` & `run-phase4-local-acceptance.ps1`)**:
    - **Root Cause**: Phase 4 fixtures asserted `GITHUB_ACTIONS=true` and `RUNNER_ENVIRONMENT=github-hosted`, and `Program.cs` / `windows-offline-executor-smoke.cjs` assumed ARM64 Windows AppContainer allowed `\GLOBAL??` (`GetFinalPathNameByHandleW`) without `FixtureDosPathLease`.
    - **Fix**: Added `DSU_LOCAL_ACCEPTANCE=1` (`local-arm64`) authorization modules (`acceptance-environment.cjs`, `AcceptanceEnvironment.cs`) that forbid `FixtureNulLease` / `FixtureDosPathLease` locally (zero AppContainer ACL relaxation), honestly classify `\GLOBAL??`-dependent AppContainer steps as `BLOCKED_DOS_CANONICALIZATION (not PASS)`, and added `windows-local-arm64-job-acceptance.cjs` to empirically exercise ARM64 native Git, Gradle, Dart, Flutter, and `javac`/`D8`/`jar` under `WindowsJobRunner.exe` Job-Object containment.

## 6. Evidence Logs & Artifact SHA-256

All raw test outputs live in `vnext/validation-evidence/logs/`:

| Log / Evidence File | Bytes | SHA-256 |
| --- | --- | --- |
| `phase4-local-arm64-acceptance.txt` | `7974` | `6f2f01c8e32e99aa1718d9ee4cf3e1a9832513e9c5dba31b8dae2e1fdd430e46` |
| `vnext-build.txt` | `41` | `fea41d0f837c19bc2e2c75192c2171bcdbccedccba7ee80bc82c5714dc28e936` |
| `vnext-npm-test.txt` | `17369` | `c753e2a88370d3dc7d018e2f34275c8e10a01b67292a2276457c310862baddd4` |
| `vnext-issue29-windows.txt` | `2769` | `417fdc37eaa5ff279620b0ac6070391349cedf8e4fc853b8947592b78b9ec5ce` |
| `vnext-issue31-windows.txt` | `1554` | `5e39c1dd34c49b6df1d090c3fd2330bb220294634a75a00afe4bbee15c69a181` |
| `toolchain-pe-inventory.txt` | `6142` | `75d96e702dc94786e4beba32fd7de6c111c45d757ba1d271304e902a0a55d3b7` |
| `official-agent-baseline.txt` | `1475` | `d6bdfc1e2edcebf714ba2da227343513cc0bd40579abaacd5874105146641cd6` |
| `root-npm-test.txt` | `1890` | `26e890fc7369ad256d0371a0ea8bac98f6d3817475857d502efbca50a1e90cf4` |

Produced fixture artifact digests observed in `phase4-local-arm64-acceptance.txt`:
- Gradle `gradle-test-result.json`: `87bde29b879ef9ee278719901f6426bbba1276277c0d6e6f41692bd40c719e32`
- Dart `pubspec.lock`: `9bab636fb80624da8e95970414ca94388b7cefdcd5124e7209d203e008b84fdb`
- Android `classes.dex`: `4ef93e4b55bec5e37a3dce1e9c1568104201b89b20463d8058f8130275a041c6`
- Android `classes-unsigned.jar`: `9fc953ced9237391837f0c63f225d6520ac22830bff7a99293b3fdc55fa8f852`

## 7. Open Work & External Blockers

1. **Windows 11 Build 28000 ARM64 Zero-Capability AppContainer vs `\GLOBAL??` (`GetFinalPathNameByHandleW`)**:
   - Without host-wide `\GLOBAL??` name-query DACL leases (`FixtureDosPathLease`), Windows denies `GetFinalPathNameByHandleW` / `Path.toRealPath` / OpenJDK `File.createTempFile` inside a zero-capability AppContainer on this ARM64 OS build. This blocks Gradle (`TempFiles`), Dart (`Platform.resolvedExecutable`), Flutter snapshot (`flutter_tools.snapshot`), and MinGW Git cwd lookup inside AppContainer, whereas Node/npm/Python/pytest/`java --version`/`git --version`/IPC all pass cleanly. Note: on GitHub-hosted `windows-11-arm` CI runners, `Program.cs` currently only acquires `FixtureDosPathLease` when `Architecture.X64`; hosted ARM64 CI runs should be checked if runner OS image matches Build 28000 behavior.
2. **Android ARM64 Native Upstream Gaps**:
   - Google Platform-Tools `37.0.3` for Windows only ships `x86` (`0x014c`) binaries; Android Build-Tools `36.0.0` `aapt2.exe` is `x64` (`0x8664`) with `x86` DLLs. Full ARM64-native `adb` and `aapt2` APK linking remain upstream-blocked.
3. **Node `libuv` `stdio: 'pipe'` Inside AppContainer**:
   - Inside an AppContainer, any Node child process spawned with `stdio: 'pipe'` deadlocks in `libuv` (`\\?\pipe\uv\*`). Tooling running inside AppContainer should rely on inherited handles or `\\.\pipe\LOCAL\*`.
4. **Flutter Test in AppContainer**:
   - Remains intentionally fail-closed (`FLUTTER_TEST_LOOPBACK_TRANSPORT_BLOCKED`) per security policy.

## 8. Proof Official Agent Remained Untouched

Captured from `Win32_Process` in `logs/official-agent-baseline.txt` (`2026-12-08T12:35:40+08:00`) and verified unchanged before and after all work:
- PID `12652` (`wscript.exe`, `launch-daemon.vbs`, created `2026/12/7 下午 04:08:31`)
- PID `13780` (`node.exe`, `agent-daemon.js`, parent `12652`, created `2026/12/7 下午 04:08:38`)
- PID `4656` (`shutdown-watcher-arm64.exe --lifecycle-guard`, parent `13780`, created `2026/12/7 下午 04:09:27`)
- PID `11036` (`shutdown-watcher-arm64.exe`, parent `13780`, created `2026/12/7 下午 04:10:09`)
- PID `17732` (`node.exe`, `agent-cli.js --supervised-recovery-delay-ms 0`, parent `13780`, created `2026/12/7 下午 04:10:11`)

All executing from `C:\Users\testuser\AppData\Local\devspace-ultra-139c5b9\vnext\...` with zero restarts or modifications.
