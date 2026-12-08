# Phase 4 Native Acceptance Report — Windows 11 ARM64 (R2 Root Cause & Verification)

- **Branch**: `validation/pr28-phase4-arm64`
- **Baseline Commit**: `363262b789bc2099a5b75ba93ab77363aa748a60`
- **Acceptance Scope**: Isolated Phase 4 local/native validation worktree (`C:/Users/testuser/.gemini/antigravity/worktrees/devspace-ultra/phase4_native_acceptance`)
- **Target Host**: Windows 11 Build `28000` (`10.0.28000.0`) ARM64
- **Acceptance Rule**: Machine-readable tri-state reporting (`PASS` / `FAIL` / `BLOCKED`). Outer summaries never mask `BLOCKED` toolchains as `PASS`, and x86/x64 emulation compatibility runs are strictly segregated from `ARM64 Native`.

---

## 1. Executive Summary

R2 resolves all R1 root-cause questions (P0–P3) with repeatable, machine-readable probes, raw logs, and isolated unit/integration tests while preserving workstation security boundaries (no global `\GLOBAL??` DACL changes, no global loopback exemptions, no AppContainer downgrade, and zero modifications to the live official Agent):

| Gate / Scope | R2 Verdict | Counts / Metrics | Evidence Log |
| :--- | :--- | :--- | :--- |
| `vnext` TypeScript build (`npm --prefix vnext run build`) + `vnext/dist` consistency | **PASS** | Exit `0`, `git diff -- vnext/dist` empty | [vnext-build.txt](logs/vnext-build.txt) |
| Root `npm ci` + `npm test` (`verify:ultra`) | **PASS** | `376` packages installed, syntax + `chat-swarm`, `browser-control`, `capability-runtime` passed | [root-npm-test.txt](logs/root-npm-test.txt) |
| `vnext` `npm test` | **PASS** | `766 passed, 0 failed` | [vnext-npm-test.txt](logs/vnext-npm-test.txt) |
| Issue #29 isolated suite | **PASS** | `57 passed, 0 failed` (`6` unit, `44` fencing, `7` daemon) | [vnext-issue29-windows.txt](logs/vnext-issue29-windows.txt) |
| Issue #31 isolated suite | **PASS** | `24 passed, 0 failed` (`8` unit, `7` gateway, `9` local) | [vnext-issue31-windows.txt](logs/vnext-issue31-windows.txt) |
| Phase 4 Local ARM64 Runner (`run-phase4-local-acceptance.ps1`) | **BLOCKED** (`PARTIAL_WITH_BLOCKED`) | `PASS=22, FAIL=0, BLOCKED=10` (exit `0`, fail-closed non-masking status) | [phase4-local-arm64-acceptance-summary.json](logs/phase4-local-arm64-acceptance-summary.json) |
| — AppContainer (`local-arm64`) | **BLOCKED** | `PASS=7, FAIL=0, BLOCKED=7` (Node/Python/IPC/version checks `PASS`; Git cwd/Java/Dart/Flutter/ADB/Gradle/APK `BLOCKED`) | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| — Job-Object Native ARM64 (`job-object-arm64`) | **BLOCKED** | `PASS=6, FAIL=0, BLOCKED=2` (Git, Gradle+JDK21, Dart, Flutter analyze, `flutter test`, javac/D8/jar `PASS`; `adb`/`aapt2` `BLOCKED`) | [job-object-acceptance-report.json](logs/job-object-acceptance-report.json) |
| — R2 RCA Probes (`arm64-r2-rca-probes`) | **BLOCKED** | `PASS=2, FAIL=0, BLOCKED=1` (P0 DOS canon `BLOCKED`; P1 AC WS `PASS`; P2 compat emulation `PASS` as non-native) | [p0-p1-p2-probes-report.json](logs/p0-p1-p2-probes-report.json) |
| Official Agent (`devspace-ultra-139c5b9`) | **UNTOUCHED** | 5 processes verified alive (`PID 4656, 11036, 12652, 13780, 17732`) | [official-agent-baseline.txt](logs/official-agent-baseline.txt) |

---

## 2. Tri-State Acceptance Matrix (R2)

### 2.1 Strict Zero-Capability AppContainer (`scope: appcontainer`, `arch: arm64`)

| Item ID | Status | Details / Reason Code | Source |
| :--- | :--- | :--- | :--- |
| `ac_dotnet_root_non_leakage` | **PASS** | `hostDotnetRootConfigured=true`; `DOTNET_ROOT` absent in both non-staged and staged AppContainer children | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| `ac_core_boundary` | **PASS** | AppContainer token/filesystem isolation enforced | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| `ac_git_version` | **PASS** | `git version 2.54.0.windows.1` | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| `ac_node_npm` | **PASS** | `npm 10.9.8` | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| `ac_python_pytest` | **PASS** | `Python 3.13.17` | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| `ac_java_version` | **PASS** | `Java 21.0.11` | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| `ac_ipc_boundary` | **PASS** | `stdio: ok`, `pipe connect: ok`, same-sandbox `tcp connect: ok`, `host: ETIMEDOUT` | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| `p1_flutter_tester_ac_http_ws` | **PASS** | ARM64 `flutter_tester.exe` (`0xaa64`) inside strict AC with `loopbackExemptionUsed: false` connects over `ws://127.0.0.1:<port>/ws` (`exit=0`) | [p0-p1-p2-probes-report.json](logs/p0-p1-p2-probes-report.json) |
| `ac_git_worktree` | **BLOCKED** | `P0_DOS_CANONICALIZATION_GLOBAL_NAMESPACE_DENIED` (`fatal: unable to get current working directory: Permission denied`) | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| `ac_gradle_test` | **BLOCKED** | `P0_DOS_CANONICALIZATION_GLOBAL_NAMESPACE_DENIED` (`WindowsLinkSupport.getRealPath` / `WinNTFileSystem.getNameMax0`) | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| `ac_dart` | **BLOCKED** | `P0_DOS_CANONICALIZATION_GLOBAL_NAMESPACE_DENIED` (`dart --version` works; Dart script execution crashes resolving executable) | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| `ac_flutter_snapshot` | **BLOCKED** | `P0_DOS_CANONICALIZATION_GLOBAL_NAMESPACE_DENIED` (`flutter_tools.snapshot` canonicalization OS error `5`) | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| `ac_flutter_test_profile` | **BLOCKED** | `P0_DOS_CANONICALIZATION_AND_PREPARED_SANDBOX_BLOCKED` (`FLUTTER_TEST_PREPARED_SANDBOX_BLOCKED`) | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| `ac_android_platform_tools` | **BLOCKED** | `blocked-architecture-mismatch` (`adb.exe` is `x86`) | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| `ac_android_apk` | **BLOCKED** | `BLOCKED_AAPT2_ARCHITECTURE` (`aapt2.exe` is `x64`) | [appcontainer-acceptance-report.json](logs/appcontainer-acceptance-report.json) |
| `p0_appcontainer_dos_canonicalization` | **BLOCKED** | `GLOBAL_OBJECT_NAMESPACE_AND_MOUNTMGR_MISSING_ALL_APP_PACKAGES_SID` | [p0-p1-p2-probes-report.json](logs/p0-p1-p2-probes-report.json) |

### 2.2 Job-Object Native ARM64 (`scope: job-object-arm64`, `arch: arm64`)

| Item ID | Status | Details / Hashes / Timings | Source |
| :--- | :--- | :--- | :--- |
| `job_arm64_git` | **PASS** | ARM64 Git worktree operations via `WindowsJobRunner.exe` | [job-object-acceptance-report.json](logs/job-object-acceptance-report.json) |
| `job_arm64_gradle_jdk21` | **PASS** | `21156 ms`, output digest `87bde29b879ef9ee278719901f6426bbba1276277c0d6e6f41692bd40c719e32` | [job-object-acceptance-report.json](logs/job-object-acceptance-report.json) |
| `job_arm64_dart` | **PASS** | `lockSha256=9bab636fb80624da8e95970414ca94388b7cefdcd5124e7209d203e008b84fdb` | [job-object-acceptance-report.json](logs/job-object-acceptance-report.json) |
| `job_arm64_flutter_version_pub_analyze` | **PASS** | Flutter `3.44.9` / Dart `3.12.2`, `testerArch=arm64` | [job-object-acceptance-report.json](logs/job-object-acceptance-report.json) |
| `job_arm64_flutter_test` | **PASS** | Real `flutter test --no-pub --file-reporter=json:...`: `2/2` passed, `0` failed, `wallDurationMs=7447`, `protocolDurationMs=6299` | [flutter-test-summary.json](logs/flutter-test-summary.json) |
| `job_arm64_android_javac_d8_jar` | **PASS** | `dexSha256=4ef93e4b55bec5e37a3dce1e9c1568104201b89b20463d8058f8130275a041c6`, `jarSha256=55179086673aaec83a1566b458a698fe5f3a3a7407fe4a322f3dc7517f5b8d14` | [job-object-acceptance-report.json](logs/job-object-acceptance-report.json) |
| `job_arm64_android_platform_tools_adb` | **BLOCKED** | `blocked-architecture-mismatch` (`adb.exe` `37.0.3` is `x86`, required `arm64`) | [job-object-acceptance-report.json](logs/job-object-acceptance-report.json) |
| `job_arm64_android_build_tools_aapt2` | **BLOCKED** | `blocked-architecture-mismatch` (`aapt2.exe` `36.0.0` is `x64`, required `arm64`) | [job-object-acceptance-report.json](logs/job-object-acceptance-report.json) |

### 2.3 Isolated Emulation Compatibility Mode (`scope: compat-x86-x64-emulation-non-native`)

> [!IMPORTANT]
> Strictly separated from `ARM64 Native` acceptance (`isArm64Native: false`, `nativeArm64Status: "BLOCKED"`).

| Item ID | Scope & Arch | Emulation Result | Native ARM64 Verdict | Evidence |
| :--- | :--- | :--- | :--- | :--- |
| `p2_android_compat_emulated_x86_x64` | `compat-x86-x64-emulation-non-native` (`x86+x64-emulated-on-arm64`) | **PASS (Compat Only)** — `adb.exe 37.0.3 (x86 0x014c)` + `aapt2.exe 36.0.0 (x64 0x8664)` + ARM64 `javac`/`D8`/`jar` -> unsigned APK `c1346227048eeb35f04b9b494902172c191aad7288b0f152ccd0278ae730a7a0` | **BLOCKED** | [p0-p1-p2-probes-report.json](logs/p0-p1-p2-probes-report.json) |

---

## 3. P0 Root Cause Analysis — AppContainer DOS Canonicalization on Windows 11 Build 28000 ARM64

Raw probe output: [p0-appcontainer-dos-canonicalization-rca.txt](logs/p0-appcontainer-dos-canonicalization-rca.txt).

### 3.1 Exact Kernel Object DACL & `SeAccessCheck` Findings (Read-Only Inspection)

On Windows 11 Build `28000` (`10.0.28000.0`) ARM64, read-only security descriptor inspection of the Windows Object Manager and device namespace established why canonicalization fails inside a zero-capability AppContainer (`TokenIsAppContainer=1`):

1. `\GLOBAL??`, `\GLOBAL??\C:`, `\GLOBAL??\MountPointManager`, and `\\.\MountPointManager` (`\Device\MountPointManager`) grant access to `S-1-1-0` (`Everyone`), `S-1-5-12` (`RESTRICTED`), `SYSTEM`, and `Administrators`, **but do NOT contain `S-1-15-2-1` (`ALL APPLICATION PACKAGES`)**.
2. Under `SeAccessCheck`, an AppContainer token requires an explicit grant matching `ALL APPLICATION PACKAGES` (`S-1-15-2-1`) or the specific package SID; `S-1-1-0` (`Everyone`) alone does **not** grant access to AppContainer tokens.
3. Consequently, inside a strict zero-capability AppContainer:
   - `GetFinalPathNameByHandleW` with `VOLUME_NAME_DOS` (`0x0`), `VOLUME_NAME_GUID` (`0x1`), or `0x8` fails with `ERROR_ACCESS_DENIED` (`5`).
   - `QueryDosDeviceW("C:")` fails with `err=5`.
   - `CreateFileW("\\.\MountPointManager")` and `CreateFileW("C:\\")` fail with `err=5`.
   - `GetFinalPathNameByHandleW` with `VOLUME_NAME_NT` (`0x2`) and `VOLUME_NAME_NONE` (`0x4`) succeeds (`err=0`), proving the sandbox directory handle itself is valid and the denial occurs specifically during NT-to-DOS / MountPointManager / `\GLOBAL??` resolution.

### 3.2 Evaluation of Non-Global-DACL Alternatives (`ProcessDeviceMap` Negative Proof)

To determine whether an AppContainer child can resolve DOS paths safely **without** modifying host-wide kernel object DACLs or downgrading out of AppContainer:
- Tested `ProcessDeviceMap` (`NtSetInformationProcess` class `23`) pointing to a private unnamed object directory whose DACL explicitly grants `S-1-15-2-1` / the AppContainer package SID.
- **Observed Result (`processDeviceMapBypassedMountMgr: false`)**:
  - `NtOpenDirectoryObject(\??)` returned `STATUS_SUCCESS` (`0x00000000`).
  - `NtOpenSymbolicLinkObject(\??\C:)` still returned `STATUS_ACCESS_DENIED` (`0xC0000022`).
  - `CreateFileW("\\.\MountPointManager")` still hit `\Device\MountPointManager` and returned `err=5`.
  - `GetFinalPathNameByHandleW(0x0)` still failed with `err=5`.
- Drive-root NTFS ACL grants likewise cannot unblock kernel `\GLOBAL??` or `\Device\MountPointManager` lookups.

### 3.3 Exact Toolchain Failure Signatures in Strict AppContainer

| Toolchain | Version | Binary Check (`--version`) | Worktree / Execution Failure in Strict Zero-Capability AppContainer |
| :--- | :--- | :--- | :--- |
| **Git** | `2.54.0.windows.1` | PASS | `fatal: unable to get current working directory: Permission denied` (exit `0x80`) |
| **OpenJDK / Gradle** | `Java 21.0.11` | PASS | `WindowsLinkSupport.getRealPath` (`AccessDeniedException`) + `WinNTFileSystem.getNameMax0` (`IOException`) |
| **Dart** | `3.11.5` (AppContainer runtime check) | PASS | `_Platform.resolvedExecutable` null crash (OS error `5`) |
| **Flutter** | `3.44.9` | PASS (under Job-Object) | `flutter_tools.snapshot` path canonicalization OS error `5` |

**P0 Decision**: Retain **`BLOCKED`** for strict AppContainer execution of Git worktree, Gradle/JDK21, Dart, and Flutter on Windows 11 Build `28000` ARM64. Do **not** alter host global kernel DACLs and do **not** downgrade AppContainer sandboxing. Execution requiring these toolchains must run via the explicit `WindowsJobRunner.exe` (`job-object-arm64`) runner tier.

---

## 4. P1 Re-Evaluation — Flutter Test Loopback vs Prepared Sandbox & Repeatable Runner Evidence

### 4.1 Replacement of `FLUTTER_TEST_LOOPBACK_TRANSPORT_BLOCKED`

In R1, strict AppContainer failure for `flutter test` was attributed to `FLUTTER_TEST_LOOPBACK_TRANSPORT_BLOCKED`. R2 IPC and `flutter_tester.exe` experiments disproved loopback transport as the root cause:
1. `ac_ipc_boundary` already proved same-AppContainer `127.0.0.1` TCP succeeds while host TCP returns `ETIMEDOUT`.
2. `p1_flutter_tester_ac_http_ws` launched ARM64 `flutter_tester.exe` (`0xaa64`) inside a strict zero-capability AppContainer with **zero global loopback exemptions** (`loopbackExemptionUsed: false`), executed compiled `probe.dill`, and completed a WebSocket exchange over `ws://127.0.0.1:<port>/ws` (`exit=0`, `TESTER_WS_REPLY {"ok":true}`).
3. Therefore `vnext/scripts/flutter-project-profile.ts` replaced `FLUTTER_TEST_LOOPBACK_TRANSPORT_BLOCKED` with `FLUTTER_TEST_PREPARED_SANDBOX_BLOCKED` (verified by `flutter-project-profile.test.cjs`: `FLUTTER_PROJECT_PROFILE_CONTRACT PASS 13 assertions`), accurately reflecting that the strict AppContainer blocker is P0 DOS canonicalization plus unactivated full `flutter_tools` child process orchestration, **not** same-sandbox `127.0.0.1` HTTP/WebSocket.

### 4.2 Repeatable Real `flutter test` Evidence Under Job-Object Native ARM64

Real `flutter test --no-pub --file-reporter=json:...` is now integrated into [windows-local-arm64-job-acceptance.cjs](../tests/windows-local-arm64-job-acceptance.cjs) via `WindowsJobRunner.exe` (`job_arm64_flutter_test`):
- **Flutter / Dart / Tester Arch**: Flutter `3.44.9`, Dart `3.12.2`, `flutter_tester.exe` PE `arm64`
- **Test Count**: `totalTests=2`, `passedTests=2`, `failedTests=0`, `skippedTests=0` (`renders FixtureBox label`, `pure arithmetic sanity check`)
- **Measured Duration**: `wallDurationMs=7447`, `protocolDurationMs=6299`
- **Archived Evidence**:
  - Raw stdout/stderr log: [flutter-test-raw.log](logs/flutter-test-raw.log) (`296` bytes)
  - Raw NDJSON reporter events: [flutter-test-report.ndjson](logs/flutter-test-report.ndjson) (`1804` bytes, SHA-256 `df24edfeb349a3fe7c51890c6c4f4e86a2abac85b88b6259e07231721b58c23d`)
  - Structured summary JSON: [flutter-test-summary.json](logs/flutter-test-summary.json) (`387` bytes)

> [!NOTE]
> **R1 `12.1s` Clarification**: The R1 report cited `12.1s` from a one-off interactive `flutter test` run whose raw stdout and `--file-reporter=json` output had not been saved to `vnext/validation-evidence/logs/`. Rather than fabricating or back-filling an unarchived `12.1s` log, R2 integrated repeatable `flutter test` execution into `windows-local-arm64-job-acceptance.cjs`, archiving the full raw stdout, NDJSON test report, and summary JSON above (`wallDurationMs=7447`, `protocolDurationMs=6299`).

---

## 5. P2 Android ARM64 Upstream Analysis & Architectural Recommendations

1. **Upstream SDK Distribution**: Inspection of Google's Android SDK repository manifest (`repository2-1.xml`) shows only `linux`, `macosx`, and `windows` under `<host-os>` with empty `<host-arch>` metadata; no `windows-arm64` host tools package exists upstream or on Google Maven for `aapt2`.
2. **Installed Local SDK PE Inventory** ([toolchain-pe-inventory.txt](logs/toolchain-pe-inventory.txt)):
   - `build-tools` `36.0.0`, `36.1.0`, `37.0.0`: `aapt2.exe` is `x64` (`0x8664`); `37.0.0` `zipalign.exe` is `x86` (`0x014c`).
   - `platform-tools` `37.0.3`: `adb.exe` is `x86` (`0x014c`).
3. **AOSP Custom Cross-Compilation Assessment**: Building native Windows ARM64 `aapt2` and `adb` from AOSP (`platform/frameworks/base/tools/aapt2`, `platform/packages/modules/adb`) requires maintaining out-of-tree Soong/MinGW/LLVM cross-compile patches against upstream Linux/x64 Windows host targets, with recurring toolchain breakages (`protobuf`, `libziparchive`, `boringssl`, `libbase`, WinUSB/ADB driver shims). This is high maintenance cost and unverified upstream.
4. **Pure ARM64 Native Android Sub-Pipeline vs Isolated Compatibility Mode**:
   - Java/DEX compilation (`javac` + `D8` + `jar`) succeeds **100% natively on ARM64** under `WindowsJobRunner.exe` (`job_arm64_android_javac_d8_jar`: `PASS`).
   - Full APK resource packaging (`aapt2.exe` `x64`) and `adb.exe` (`x86`) succeed under Windows 11 ARM64 emulation (`p2_android_compat_emulated_x86_x64`), verified without touching any physical Android device or release signing key (`compatUnsignedApkSha256=c1346227048eeb35f04b9b494902172c191aad7288b0f152ccd0278ae730a7a0`).
5. **Architectural Recommendation**:
   - Keep `ARM64 Native` status strictly **`BLOCKED`** for full Android APK packaging and ADB (`aapt2`/`adb`) until Google ships official `windows-arm64` SDK host binaries.
   - Support an **explicit opt-in compatibility profile** (`compat-x86-x64-emulation-non-native`) isolated in telemetry/capability negotiation so callers never confuse emulated x86/x64 `aapt2`/`adb` with native ARM64 support, or route Android APK/device workflows to Linux `x86_64` / macOS runners via the gateway.

---

## 6. P3 Acceptance Quality Fixes & `DOTNET_ROOT` Isolation Verification

1. **Tri-State Reporting Without Masking**: Updated `run-phase4-local-acceptance.ps1`, `windows-offline-executor-smoke.cjs`, `windows-local-arm64-job-acceptance.cjs`, `windows-staged-android-apk-fixture.cjs`, and `windows-arm64-rca-probe/Program.cs` so `PASS`, `FAIL`, and `BLOCKED` are emitted as distinct machine-readable counts and statuses (`OFFLINE_EXECUTOR_INTEGRATION BLOCKED arm64`, `PHASE4_JOB_OBJECT_NATIVE_ARM64_ACCEPTANCE BLOCKED`, `PHASE4_LOCAL_ARM64_ACCEPTANCE BLOCKED (PASS=22 FAIL=0 BLOCKED=10)`).
2. **`DOTNET_ROOT` Trusted-Runner Propagation & AppContainer Non-Leakage**:
   - `vnext/tests/unit/offline-runner-plan.test.ts`: asserts `DOTNET_ROOT` is excluded from non-runner command environments.
   - `vnext/tests/windows-job-runner-smoke.cjs`: asserts `DOTNET_ROOT_TRUSTED_RUNNER_PROPAGATION PASS arm64`.
   - `vnext/tests/windows-appcontainer-fixture/Probe.cjs` & `StagedToolchainProbe.cjs` via `windows-offline-executor-smoke.cjs`: asserts `DOTNET_ROOT_APPCONTAINER_NON_LEAKAGE PASS arm64 {"hostDotnetRootConfigured":true}` in both non-staged and staged AppContainer child processes.
3. **Root Dependencies, `npm test`, and `vnext/dist` Consistency**:
   - Installed root dependencies with `npm ci` (`added 376 packages`, exit `0`) and ran root `npm test` (`verify:ultra` PASS).
   - Verified `npm --prefix vnext run build` (`tsc`) leaves `git diff -- vnext/dist` empty.

---

## 7. Archived Evidence & Log Inventory (`vnext/validation-evidence/logs/`)

| File | Bytes | SHA-256 |
| :--- | ---: | :--- |
| `appcontainer-acceptance-report.json` | 2891 | `e332cd3c8a05b05cb3588ad64c5d3b92f9c4ba0d4b81f5ccb55980c12fab00e4` |
| `flutter-test-raw.log` | 296 | `1367b409dba802c3c7da04bd4d77415289c1732b4581742a2e42a292e500bc4c` |
| `flutter-test-report.ndjson` | 1804 | `df24edfeb349a3fe7c51890c6c4f4e86a2abac85b88b6259e07231721b58c23d` |
| `flutter-test-summary.json` | 387 | `75bb42e6095af25ba8e49e5718fb350fe1a0d226222a394f709eb184f1f5630e` |
| `job-object-acceptance-report.json` | 2438 | `f9b81af3a33d686309aef470072d0e0c505e02cfbaa0f20fc1960c2d6cc59e1b` |
| `official-agent-baseline.txt` | 1475 | `f8bea3c26d784e82030728b2682a395cc1c96d1b5652d8036881100aa1ab1b3c` |
| `p0-appcontainer-dos-canonicalization-rca.txt` | 8092 | `abff4024faa2fe2e389bed41034dfef935bd111f41799b7f2a0871ac1da8cd87` |
| `p0-p1-p2-probes-report.json` | 1645 | `94a3628f07cc7f2f4bf71d33998fe569f2139bcf60665e81be7974a592258d50` |
| `phase4-local-arm64-acceptance-summary.json` | 7762 | `9b065f308cdf424bf1b46ea5baa0e7d74a6c5c64f088029521403c64f1c46aae` |
| `phase4-local-arm64-acceptance.txt` | 20143 | `5f76194a43c44b317106135d40bc90eac55e3c4dcc7dcbe6c59c9adfb1e0c1d7` |
| `root-npm-test.txt` | 2316 | `449e0bf9f83907074b81e12227b33e181cf5849fed32f25c171528c19caf3fd4` |
| `toolchain-pe-inventory.txt` | 6142 | `75d96e702dc94786e4beba32fd7de6c111c45d757ba1d271304e902a0a55d3b7` |
| `vnext-build.txt` | 41 | `fea41d0f837c19bc2e2c75192c2171bcdbccedccba7ee80bc82c5714dc28e936` |
| `vnext-issue29-windows.txt` | 437 | `348dd744de07a8730805a43b1e44ce21cebbd78869f67898f8cb54bc9e67cec1` |
| `vnext-issue31-windows.txt` | 279 | `8ff115f52e3da2cc3a7abc84b344ebb839be41f50c5593f038e61c46e20` |
| `vnext-npm-test.txt` | 7429 | `780beab59fe7006902bc087f22cc9a69cc3abe28a39e85cb2dca6968497b8a98` |
