# DevSpace Ultra — Phase 7 Native Workstation Acceptance Report

- **Repository**: `h104651/devspace-ultra`
- **Base Branch**: `validation/pr28-phase4-6-integration`
- **Base Commit SHA**: `174d33cf987c7457fd15f87216952c0afdedb249`
- **Acceptance Branch**: `phase7_native_workstation_acceptance`
- **Code & Evidence Commit SHA**: `507f8986c0fb6c89187b9e6b6bded9648a6c173c`
- **Execution Host (Workstation-1)**: `TESTPC` (`AGENT_NAME=Workstation-1`, `AGENT_ID=win11-arm64-workstation`, Windows 11 Pro `10.0.28000` Build `28000`, `Arm64`)
- **Workstation-2 (`win11-arm64-node2`)**: **COMPLETED INDEPENDENTLY** — see [PHASE7_WS2_NATIVE_WORKSTATION_ACCEPTANCE_REPORT.md](PHASE7_WS2_NATIVE_WORKSTATION_ACCEPTANCE_REPORT.md) and [phase7-ws2/](vnext/validation-evidence/logs/phase7-ws2/) (security acceptance results strictly per-device and never shared)

---

## 1. P0 — Native Acceptance Environment Recovery (`PASS`)

Reused the existing verified Phase 4 R1/R2 ARM64 staging root without modifying host-global settings or installing `.NET 8` globally:

| Component | Path | Arch / Version | Verified SHA-256 |
| :--- | :--- | :--- | :--- |
| StagingRoot | `C:\Users\testuser\.gemini\antigravity\brain\72267e71-3198-494a-8766-c44ed4ef7a78\scratch` | — | — |
| `.NET 8` SDK (`-DotnetExe`) | `...\scratch\dotnet8\dotnet.exe` | `arm64` / `8.0.428` | `21c8d98acaa9251eb44fd03491491ef3846d0d255f94a8390e13e981b870fb55` |
| Node.js | `C:\Program Files\nodejs\node.exe` | `arm64 (0xaa64)` / `v22.23.2` | `97cce5301a815d2dce07ac5bfd1e6039eae88185ec1d10ae4f8cb712f1732878` |
| Git (`clangarm64`) | `C:\Program Files\Git\clangarm64\bin\git.exe` | `arm64 (0xaa64)` / `2.54.0.windows.1` | `074647aecd1818ff50535751ee0361a80a6afb0f7311d57d9c9467e95931d94c` |
| OpenJDK 21 (`java.exe`) | `...\scratch\stage\jdk\jdk-21.0.11+10\bin\java.exe` | `arm64 (0xaa64)` / `21.0.11` | `d8f09a8857080fd47b585abbd59c4241f72d189bf3ec634eaf43532edbd866e9` |
| OpenJDK 21 (`javac.exe`) | `...\scratch\stage\jdk\jdk-21.0.11+10\bin\javac.exe` | `arm64 (0xaa64)` / `21.0.11` | `21cae4d133bbb118c71b2d65d1b7054f714414418c4d1748fc58cc4389c78a26` |
| Python | `...\scratch\stage\python313\tools\python.exe` | `arm64 (0xaa64)` / `3.13.17` | `46851212e3a4fc1846086dc9c7be10aeb156320b1f68dfbd86eafa56a4b0d8b4` |
| Dart SDK | `...\scratch\stage\dart\dart-sdk\bin\dart.exe` | `arm64 (0xaa64)` / `3.11.5` | `7d3cb330a97afe6e45618b1ca7f509dd48a0d994f84f99cc5a90d945a6d140ce` |
| Flutter Archive | `...\scratch\dl\flutter_windows_3.44.9-stable.zip` | `3.44.9-stable` | `8ef1107d226654736755bc51b969d6bd46787ff0241650f942e774fb0ca7d0ac` |
| Android `adb.exe` | `...\scratch\stage\platform-tools\adb.exe` | `x86 (0x014c)` / `37.0.3` | `bae5ce98846b19caa74a34900850caa8b21d01976932b2ad83baeb5de5651aee` |
| Android `aapt2.exe` | `%LOCALAPPDATA%\Android\Sdk\build-tools\36.0.0\aapt2.exe` | `x64 (0x8664)` / `36.0.0` | `babf3122e515ddb954c5ac4669e085ce990536c035e3072de30127bddd6e3608` |
| `WindowsJobRunner.exe` | `vnext\native\windows-job-runner\bin\Release\net8.0\WindowsJobRunner.exe` | `arm64 (0xaa64)` / `net8.0` | `524559fb0ec500fd6d3ab8f2dc262a47ef05242be56a7c7547b83c2537bf8ed0` |

Full P0 inventory and SHA-256 verification: [12-official-agent-untouched-and-p0-env.log](vnext/validation-evidence/logs/phase7/12-official-agent-untouched-and-p0-env.log).

---

## 2. P1 — Two Bounded Admission Fixes (`PASS`)

### 2.1 Runner Security Evidence Hardening
- **Code**: [runner-inventory.ts](vnext/src/local-agent/runner-inventory.ts), [client.ts](vnext/src/local-agent/client.ts), [runner-management.test.ts](vnext/tests/unit/runner-management.test.ts)
- **Fixes Applied**:
  - Defined `REQUIRED_NEGATIVE_SECURITY_IDS_BY_TIER` (`strict_appcontainer`: `ac_dotnet_root_non_leakage`, `ac_core_boundary`, `ac_ipc_boundary`; `isolated_build`: `job_dotnet_root_non_leakage`, `job_process_tree_drain`, `job_host_fallback_denied`; `compatibility_runner`: `compat_job_object_boundary`, `compat_dotnet_root_non_leakage`, `compat_host_fallback_denied`).
  - Removed optional omissions in `isValidSecurityEvidence` for local report admission: `counts` (`counts.PASS === items.length`, `FAIL === 0`, `BLOCKED === 0`), `items` (non-empty, unique IDs, all `PASS`, covering full tier required negative security ID set), `negativeSecurityTestsFailed === 0`, `negativeSecurityTestsPassed >= requiredIds.length`, `executablePath`, `tier`, `cpuArchitecture`/`arch`, and `isFullSecuritySandbox` (`true` for `strict_appcontainer`, `false` for weaker tiers).
  - Enforced mandatory `expectedPolicyFingerprint` (`RUNNER_POLICY_FINGERPRINT_MISMATCH` if omitted or invalid) and mandatory protected `trustedReportDirs` (`isTrustedProtectedDir` rejecting omitted/empty dirs, symlinks, `os.tmpdir()` root, and POSIX group/world-writable dirs; returning `RUNNER_SECURITY_REPORT_UNTRUSTED`).
  - Wired `trustedReportDirs` through `LocalAgentClientConfig` to `RunnerManager` and `buildRunnerInventory`.
- **Verification**: `runner-management.test.ts` `10/10` PASS ([06-p1-runner-management-e2e.log](vnext/validation-evidence/logs/phase7/06-p1-runner-management-e2e.log)), explicitly proving tampered reports, `overallStatus=PASS`-only minimal JSONs, omitted `counts`/`items`, incomplete negative security ID sets, missing/mismatched `policyFingerprint`, and untrusted report directories stay `BLOCKED`.

### 2.2 R2 Replay / Retention Concurrency Lock
- **Code**: [large-artifact-coordinator.ts](vnext/src/gateway/large-artifact-coordinator.ts), [gateway-durable-object.ts](vnext/src/cloudflare/gateway-durable-object.ts), [r2-cost-guard.test.ts](vnext/tests/cloudflare/r2-cost-guard.test.ts)
- **Fixes Applied**:
  - Updated `LargeArtifactTransferCoordinator.finishAndCommit` replay path to acquire `this.finishing` (`this.finishing.add(key)` in `try/finally`) matching the initial commit path, and check `isArtifactR2CleanupInFlight(artifactId)` before acquiring and inside `replayAllowed`.
  - Updated `GatewayDurableObject.performCleanupExpiredArtifacts` to track in-flight R2 deletions in `retentionDeletingArtifactIds` synchronously before `headArtifact`/`deleteArtifact` (and wired `isArtifactR2CleanupInFlight` into `LargeArtifactTransferCoordinator`), while `isKeyPublishing(key)` skips artifacts currently undergoing terminal ACK replay.
- **Verification**: `r2-cost-guard.test.ts` `27/27` PASS + `r2-durable-accounting.test.cjs` `10/10` PASS + `large-artifact-publication.test.cjs` `17/17` PASS ([07-p1-r2-cost-guard-concurrency.log](vnext/validation-evidence/logs/phase7/07-p1-r2-cost-guard-concurrency.log)), deterministically proving:
  - Replay paused in `R2.get` is never deleted by concurrent retention cleanup (`isKeyPublishing(key) === true`, `cleaned === 0`).
  - Retention paused mid-`R2.delete` rejects concurrent replay with `LARGE_TRANSFER_BUSY` (no success ACK) and preserves Agent spool; post-delete replay rejects with `LARGE_R2_RETENTION_EXPIRED` and preserves Agent spool.
  - Uncertain R2 delete/get failures release locks cleanly and preserve Agent spool.

---

## 3. Per-Workstation Independent Acceptance Matrix

> [!IMPORTANT]
> Workstation-1 and Workstation-2 evidence are strictly independent and never shared.

| Scope / Check | Workstation-1 (`win11-arm64-workstation`, `TESTPC`) | Workstation-2 (`win11-arm64-node2`) | Evidence Source |
| :--- | :--- | :--- | :--- |
| `vnext` TypeScript Build + `tsc --noEmit` + `dist/` sync | **PASS** | **PASS** (independent; [WS2 log](vnext/validation-evidence/logs/phase7-ws2/01-vnext-build-and-dist.log)) | [01-vnext-build-and-dist.log](vnext/validation-evidence/logs/phase7/01-vnext-build-and-dist.log) |
| Root `npm test` (`verify:ultra`) | **PASS** | **PASS** ([WS2 log](vnext/validation-evidence/logs/phase7-ws2/02-root-verify-ultra.log)) | [02-root-verify-ultra.log](vnext/validation-evidence/logs/phase7/02-root-verify-ultra.log) |
| Full `vnext` Suite (`npm --prefix vnext test`) | **PASS** (`803` passed, `0` failed) | **PASS** (`803` passed, `0` failed in Medium-IL; [WS2 log](vnext/validation-evidence/logs/phase7-ws2/03-vnext-run-all-tests.log)) | [03-vnext-run-all-tests.log](vnext/validation-evidence/logs/phase7/03-vnext-run-all-tests.log) |
| Issue #29 Regression Suite | **PASS** (`57` passed, `0` failed) | **PASS** (`57` passed, `0` failed; [WS2 log](vnext/validation-evidence/logs/phase7-ws2/04-issue29-windows-tests.log)) | [04-issue29-windows-tests.log](vnext/validation-evidence/logs/phase7/04-issue29-windows-tests.log) |
| Issue #31 Regression Suite | **PASS** (`24` passed, `0` failed) | **PASS** (`24` passed, `0` failed; [WS2 log](vnext/validation-evidence/logs/phase7-ws2/05-issue31-windows-tests.log)) | [05-issue31-windows-tests.log](vnext/validation-evidence/logs/phase7/05-issue31-windows-tests.log) |
| P1 Runner Management & Security Evidence E2E | **PASS** (`10` passed, `0` failed) | **PASS** (`10` passed, `0` failed; [WS2 log](vnext/validation-evidence/logs/phase7-ws2/06-p1-runner-management-e2e.log)) | [06-p1-runner-management-e2e.log](vnext/validation-evidence/logs/phase7/06-p1-runner-management-e2e.log) |
| P1 R2 Cost Guard, Concurrency & Publication | **PASS** (`27 + 10 + 17 = 54` passed, `0` failed) | **PASS** (`27 + 10 + 17 = 54` passed, `0` failed; [WS2 log](vnext/validation-evidence/logs/phase7-ws2/07-p1-r2-cost-guard-concurrency.log)) | [07-p1-r2-cost-guard-concurrency.log](vnext/validation-evidence/logs/phase7/07-p1-r2-cost-guard-concurrency.log) |
| P2 Native ARM64 Runner (`run-phase4-local-acceptance.ps1`) | **BLOCKED** (`PASS=22, FAIL=0, BLOCKED=10`, exit `0`) | **BLOCKED** (`PASS=22, FAIL=0, BLOCKED=10`, exit `0`; [WS2 summary](vnext/validation-evidence/logs/phase7-ws2/phase4-arm64/phase4-local-arm64-acceptance-summary.json)) | [phase4-local-arm64-acceptance-summary.json](vnext/validation-evidence/logs/phase7/phase4-arm64/phase4-local-arm64-acceptance-summary.json) |
| — Strict AppContainer (`strict_appcontainer`) | **BLOCKED** (`PASS=7, FAIL=0, BLOCKED=7`; Node/Python/IPC/versions `PASS`; Git cwd/Java/Dart/Flutter/ADB/Gradle/APK `BLOCKED`) | **BLOCKED** (`PASS=7, FAIL=0, BLOCKED=7`; [WS2 report](vnext/validation-evidence/logs/phase7-ws2/phase4-arm64/appcontainer-acceptance-report.json)) | [appcontainer-acceptance-report.json](vnext/validation-evidence/logs/phase7/phase4-arm64/appcontainer-acceptance-report.json) |
| — Job-Object Native ARM64 (`isolated_build`) | **BLOCKED** (`PASS=6, FAIL=0, BLOCKED=2`; Git/Gradle+JDK21/Dart/Flutter analyze/`flutter test` `2/2`/javac+D8+jar `PASS`; `adb`/`aapt2` `BLOCKED`) | **BLOCKED** (`PASS=6, FAIL=0, BLOCKED=2`; [WS2 report](vnext/validation-evidence/logs/phase7-ws2/phase4-arm64/job-object-acceptance-report.json)) | [job-object-acceptance-report.json](vnext/validation-evidence/logs/phase7/phase4-arm64/job-object-acceptance-report.json) |
| — R2 RCA Probes (`arm64-r2-rca-probes`) | **BLOCKED** (`PASS=2, FAIL=0, BLOCKED=1`; P0 DOS canon `BLOCKED`; P1 AC WS `PASS`; P2 compat emulation `PASS` non-native) | **BLOCKED** (`PASS=2, FAIL=0, BLOCKED=1`; [WS2 probes](vnext/validation-evidence/logs/phase7-ws2/phase4-arm64/p0-p1-p2-probes-report.json)) | [p0-p1-p2-probes-report.json](vnext/validation-evidence/logs/phase7/phase4-arm64/p0-p1-p2-probes-report.json) |
| P2 Large Artifact Spool -> Gateway -> SHA-256 (`Node` + `workerd`) | **PASS** (`12 + 12 = 24` passed, `0` failed) | **PASS** (`12 + 12 = 24` passed, `0` failed; [WS2 log](vnext/validation-evidence/logs/phase7-ws2/08-p2-large-artifact-e2e.log)) | [08-p2-large-artifact-e2e.log](vnext/validation-evidence/logs/phase7/08-p2-large-artifact-e2e.log) |
| P3 Git Network (Loopback TLS Smart-HTTP Fixture) | **PASS** (`9` passed, `0` failed) | **PASS** (`9` passed, `0` failed; [WS2 log](vnext/validation-evidence/logs/phase7-ws2/10-p3-git-network-e2e.log)) | [10-p3-git-network-e2e.log](vnext/validation-evidence/logs/phase7/10-p3-git-network-e2e.log) |
| P3 Git Network (Live Public HTTPS TLS Remote) | **BLOCKED** (`MISSING_TEST_REPO_BRANCH_AND_SCOPED_TOKEN`; Build 28000 AppContainer git cwd also `BLOCKED`) | **BLOCKED** (`MISSING_TEST_REPO_BRANCH_AND_SCOPED_TOKEN`; [WS2 log](vnext/validation-evidence/logs/phase7-ws2/10-p3-git-network-e2e.log)) | [10-p3-git-network-e2e.log](vnext/validation-evidence/logs/phase7/10-p3-git-network-e2e.log) |
| P4 Isolated Candidate Agent + Isolated Gateway Acceptance | **PASS** (Registration, Heartbeat/Fencing, Policy Selection, `WindowsJobRunner.exe` >16 MiB build -> Spool -> Gateway -> SHA-256, Drain/Resume gen `1->2`, Restart Recovery) | **PASS** ([WS2 log](vnext/validation-evidence/logs/phase7-ws2/11-p4-ws2-isolated-acceptance.log) & [WS2 report](PHASE7_WS2_NATIVE_WORKSTATION_ACCEPTANCE_REPORT.md)) | [11-p4-ws1-isolated-acceptance.log](vnext/validation-evidence/logs/phase7/11-p4-ws1-isolated-acceptance.log) |
| Official Production Agent (`devspace-ultra-139c5b9`) | **UNTOUCHED** (PIDs `4656`, `11036`, `12652`, `13780`, `17732` alive since `2026/12/7`) | **UNTOUCHED** (PIDs `46060`, `54172`, `54916`, `57140`, `57520` alive since `2026/12/7`; [WS2 log](vnext/validation-evidence/logs/phase7-ws2/12-official-agent-untouched-and-p0-env.log)) | [12-official-agent-untouched-and-p0-env.log](vnext/validation-evidence/logs/phase7/12-official-agent-untouched-and-p0-env.log) |

---

## 4. Runner Security Acceptance Reports (Workstation-1)

Actual machine-readable reports generated and verified during P4 Workstation-1 acceptance:

1. **`isolated_build` (`win11-arm64-isolated-build`) — `ADMITTED` (`isFullSecuritySandbox: false`)**:
   - Report: [ws1-isolated-build-security-acceptance-report.json](vnext/validation-evidence/logs/phase7/ws1-isolated-build-security-acceptance-report.json)
   - `executableSha256`: `524559fb0ec500fd6d3ab8f2dc262a47ef05242be56a7c7547b83c2537bf8ed0` (`WindowsJobRunner.exe`, `arm64`)
   - `policyFingerprint`: `a4ef0a37dd793927042f4ab8f47e2629bef30667aaa3a22b8cad8e851ddc131e` (actual candidate Agent policy fingerprint)
   - `counts`: `PASS=3, FAIL=0, BLOCKED=0` covering all 3 required negative security IDs (`job_dotnet_root_non_leakage`, `job_process_tree_drain`, `job_host_fallback_denied`).
2. **`strict_appcontainer` (`win11-arm64-strict-appcontainer`) — `BLOCKED`**:
   - Report: [ws1-strict-appcontainer-acceptance-report.json](vnext/validation-evidence/logs/phase7/ws1-strict-appcontainer-acceptance-report.json)
   - Remains `BLOCKED` due to Windows 11 Build `28000` ARM64 `\GLOBAL??` / `\Device\MountPointManager` missing `ALL APPLICATION PACKAGES` (`S-1-15-2-1`) and `x86`/`x64` Android binaries; zero global DACL/loopback/host-fallback workarounds applied.
3. **Evaluated Inventory Snapshot**: [ws1-runner-inventory-snapshot.json](vnext/validation-evidence/logs/phase7/ws1-runner-inventory-snapshot.json).

---

## 5. P3 Live Public Git Network Required Authorizations (`BLOCKED`)

Live public HTTPS TLS Git network acceptance remains **`BLOCKED`** without touching production credentials (`gh` keyring login `h104651` with `repo,workflow,gist,read:org` scopes was explicitly refused). Enabling live P3 acceptance requires:
1. A dedicated throwaway remote Git repository (not `h104651/devspace-ultra`).
2. An approved non-protected feature branch policy rule (e.g., `feat/*` only; `main` denied).
3. A dedicated fine-grained test credential (`GIT_TEST_TOKEN`) scoped exclusively to `Contents: Read and write` on that single test repository.
4. Explicit runner-tier authorization (`isolated_build` vs resolving Windows Build `28000` AppContainer DOS canonicalization if `strict_appcontainer` is required for `git_network`).

---

## 6. Official Agent & Production Safeguards Evidence

- Live Official Agent (`devspace-ultra-139c5b9`) on Workstation-1 (`TESTPC`, `win11-arm64-workstation`) remained completely untouched throughout Phase 7:
  - `PID 12652` (`wscript.exe`, created `12/07/2026 16:08:31`)
  - `PID 13780` (`node.exe` `agent-daemon.js`, created `12/07/2026 16:08:38`)
  - `PID 4656` (`shutdown-watcher-arm64.exe --lifecycle-guard`, created `12/07/2026 16:09:27`)
  - `PID 11036` (`shutdown-watcher-arm64.exe`, created `12/07/2026 16:10:09`)
  - `PID 17732` (`node.exe` `agent-cli.js --supervised-recovery-delay-ms 0`, created `12/07/2026 16:10:11`)
- Zero changes to `C:\Users\testuser\AppData\Local\devspace-ultra-config`, `C:\Users\testuser\.devspace-ultra`, production Cloudflare Workers/Durable Objects/R2, global `\GLOBAL??` DACLs, or loopback exemptions. No PR #28 merge, no deployment, and no CI workflow triggers performed.

---

## 7. Final Capability Enablement vs Mandatory `BLOCKED` List

### Enableable Capabilities (Workstation-1 Only, Explicit `isolated_build` Opt-In Required)
- **Control Plane & Reliability**: Gateway/DO session fencing, monotonic Drain/Resume (`admissionGeneration`), Restart recovery, Large Artifact `large-v1` R2 upload/replay/retention concurrency lock, Runner Security Evidence admission gate, Issue #29 & Issue #31 guarantees.
- **Workstation-1 `isolated_build` (`WindowsJobRunner.exe` ARM64, `isFullSecuritySandbox: false`)**:
  - Native ARM64 Node/npm, Python/pytest, Git worktree, Java 21 / Gradle, Dart (`3.11.5`), Flutter (`3.44.9` analyze & `flutter test`), Android `javac`+`D8`+`jar` compilation, process tree cancellation/drain, `DOTNET_ROOT` non-leakage, and controlled build -> Large Artifact Spool -> Gateway -> SHA-256 download.
- **Workstation-1 `strict_appcontainer` (Scoped Sub-Set Only)**:
  - Node/npm, Python/pytest, `git --version`, `java -version`, `DOTNET_ROOT` non-leakage, and same-sandbox `127.0.0.1` IPC/WebSocket (`flutter_tester.exe`).

### Capabilities That MUST Remain `BLOCKED`
1. **Workstation-1 `strict_appcontainer` for Git worktree, Gradle/JDK21, Dart, Flutter snapshot/test**: blocked by Windows 11 Build `28000` ARM64 `\GLOBAL??` / `\Device\MountPointManager` missing `S-1-15-2-1` (`P0_DOS_CANONICALIZATION_GLOBAL_NAMESPACE_DENIED`).
2. **Native ARM64 Android `adb.exe` & `aapt2.exe` APK packaging**: upstream binaries are `x86` (`37.0.3`) and `x64` (`36.0.0`); emulation (`compat-x86-x64-emulation-non-native`) must remain isolated and opt-in only, never reported as ARM64 native.
3. **Live Public HTTPS TLS Git Network (`local:git_network`)**: blocked pending isolated test repository, approved feature branch rule, and scoped `GIT_TEST_TOKEN`.
4. **Workstation-2 (`win11-arm64-node2`)**: completed independently in [PHASE7_WS2_NATIVE_WORKSTATION_ACCEPTANCE_REPORT.md](PHASE7_WS2_NATIVE_WORKSTATION_ACCEPTANCE_REPORT.md) (`isolated_build` `ADMITTED`; `strict_appcontainer` Build 28000, non-ARM64 `adb`/`aapt2`, and live public remote `git_network` remain `BLOCKED` per device).

---

## 8. Raw Evidence Logs & SHA-256 Manifest

Manifest file: [evidence-sha256.txt](vnext/validation-evidence/logs/phase7/evidence-sha256.txt) (all files UTF-8 LF `\n`, matching Git blob SHA-256 byte-for-byte):

| File | Bytes | SHA-256 |
| :--- | ---: | :--- |
| `01-vnext-build-and-dist.log` | 916 | `0e5624585caedf0fc1457081c9f4f0be38256aa199db0eb0a0dd8344e49dad4b` |
| `02-root-verify-ultra.log` | 2305 | `8499616d498791838b0e1f3d0726ff736c218e7f3aea103c468f40b179781e4d` |
| `03-vnext-run-all-tests.log` | 23060 | `c32a562c66637d0210730e7f89c6b50e8db308bbfd3b94fd6f9f25e7f6d12d67` |
| `04-issue29-windows-tests.log` | 2811 | `01697813336d83a3a4ab9d7da13bcdcf4ea82199039732e94a870f1658671019` |
| `05-issue31-windows-tests.log` | 1560 | `301fe4fc1ecabd602d595dee29c18da69f9d4178e2d66daea27d9fc5c93cbb13` |
| `06-p1-runner-management-e2e.log` | 50 | `64aab2fe165f7d177fc9efa357f878b6b5426d36ec1aeee6b5aea3087a0d95df` |
| `07-p1-r2-cost-guard-concurrency.log` | 3551 | `798abc329e85433bbad27d2cc301a9b2efa0645b87b9bd60cc94b6d91552dc12` |
| `08-p2-large-artifact-e2e.log` | 153 | `66b0c9ec130a9308845446bc80e922bec0a65586aa3b61e1939e240745eee36c` |
| `09-p2-phase4-local-arm64-acceptance.log` | 128892 | `bb55e39b0d6a992bc28d99aecd9674e58d04165723228183f0353797c7c95ee0` |
| `10-p3-git-network-e2e.log` | 4006 | `ed269a17b284c39101ddf95996d205575cafcc14fcfc1d7de82ed4b8f53fc692` |
| `11-p4-ws1-isolated-acceptance.log` | 811 | `0febb77b1e4d341c4f1d13bb9e6fcc2238285db7cb884df774fff3daa9f74e0c` |
| `12-official-agent-untouched-and-p0-env.log` | 5137 | `035aed5e9d3652ad2a33e767cead899d42fbb0b7288935a526ec401ca96af09c` |
| `phase4-arm64/appcontainer-acceptance-report.json` | 2938 | `4489166e20f9d4fc52009038ec11b77e3a586b8532f993607a45fc9db0a06778` |
| `phase4-arm64/flutter-test-raw.log` | 296 | `e8c752eb9d1c029a2f4126d2f2d334a2eeb8ac01d3b3f5770f4d9a9cdafee598` |
| `phase4-arm64/flutter-test-report.ndjson` | 1804 | `6480421ba00564b9a853d121e8796485d06413532d5890baa4eb044f6c7e4abc` |
| `phase4-arm64/flutter-test-summary.json` | 387 | `7bc5681a7c06978df467118d2a728a612d8cf4b761cb26c5f25af77a568cd52d` |
| `phase4-arm64/job-object-acceptance-report.json` | 2485 | `0b95ed318ab992721bda48412e317f67cf1895e7fb2c3e3c3ef22fd501011807` |
| `phase4-arm64/p0-appcontainer-dos-canonicalization-rca.txt` | 7908 | `c2ec077be47d47bb22cbed0eb6d6543aaf3614831db25d5291d51196ea0fa783` |
| `phase4-arm64/p0-p1-p2-probes-report.json` | 1644 | `56e6e7401a8aa9d5ef65f883d26b9f9a45632e3fa2d4e7712665cc36600eed4f` |
| `phase4-arm64/phase4-local-arm64-acceptance-summary.json` | 7529 | `0fe16a117011f7e6403962fb8112edc2d17d76972fb0a7abe64ed2940bad2802` |
| `ws1-isolated-build-security-acceptance-report.json` | 1287 | `560c3678b36b7d9e4d6c8f26dc23973c6c89b49b892982772a13116394a9d59c` |
| `ws1-runner-inventory-snapshot.json` | 1908 | `3100170d83fa5fe2210d1a93df5cf67f52b70707d7f69f76bd3dcdde27b705bb` |
| `ws1-strict-appcontainer-acceptance-report.json` | 3549 | `7349f17520f12d05ec7adfd64cc9614f4e316c357593ceac2d6ef00928a1e3be` |
