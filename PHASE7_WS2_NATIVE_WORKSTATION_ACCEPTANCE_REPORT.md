# DevSpace Ultra — Phase 7 Workstation-2 (`win11-arm64-node2`) Independent Native Acceptance Report

- **Repository**: `h104651/devspace-ultra`
- **Branch**: `phase7_native_workstation_acceptance`
- **Base Commit SHA**: `95dbe2e0fad2074dcb75247b588871280fa8510b`
- **Execution Host (Workstation-2)**: `TESTPC` (`AGENT_NAME=Workstation-2`, `AGENT_ID=win11-arm64-node2`, Windows 11 Pro `10.0.28000` Build `28000`, `Arm64`, CPU `NVIDIA RTX Spark N1X (6144-core GPU, 20-core CPU)`, Node.js `win32/arm64 v24.18.0`, Git `2.55.0.windows.2`)
- **Independence Policy**: Executed independently on Workstation-2 (`win11-arm64-node2`) without sharing Workstation-1's runner security acceptance reports, binaries, or evidence. Zero product features redeveloped; reused existing toolchains and test suites.

---

## 1. P0 — Workstation-2 Native Acceptance Environment & Integrity Isolation (`PASS`)

All staged toolchains were verified by PE machine header and SHA-256 inside an isolated conversation scratch root without modifying host-global settings, PATH, registry, or installing `.NET 8` globally:

| Component | Path | Arch / Version | Verified SHA-256 |
| :--- | :--- | :--- | :--- |
| StagingRoot | `C:\Users\testuser\.gemini\antigravity\brain\19116187-d00a-438f-8dee-3504d5a504a6\scratch` | — | — |
| `.NET 8` SDK (`-DotnetExe`) | `...\scratch\dotnet8\dotnet.exe` | `arm64 (0xaa64)` / `8.0.428` | `21c8d98acaa9251eb44fd03491491ef3846d0d255f94a8390e13e981b870fb55` |
| Node.js | `C:\Program Files\nodejs\node.exe` | `arm64 (0xaa64)` / `v24.18.0` | `c7225670c3f477778e18c43a55867f7a0d76468221245e5981ab80eb953c8102` |
| Git (`clangarm64`) | `C:\Program Files\Git\clangarm64\bin\git.exe` | `arm64 (0xaa64)` / `2.55.0.windows.2` | `824e5ecda3b82f263f8e0af243a26447c193c3d2048807573d56de567f23c135` |
| OpenJDK 21 (`java.exe`) | `...\scratch\stage\jdk\jdk-21.0.11+10\bin\java.exe` | `arm64 (0xaa64)` / `21.0.11` | `d8f09a8857080fd47b585abbd59c4241f72d189bf3ec634eaf43532edbd866e9` |
| OpenJDK 21 (`javac.exe`) | `...\scratch\stage\jdk\jdk-21.0.11+10\bin\javac.exe` | `arm64 (0xaa64)` / `21.0.11` | `21cae4d133bbb118c71b2d65d1b7054f714414418c4d1748fc58cc4389c78a26` |
| Python | `...\scratch\stage\python313\tools\python.exe` | `arm64 (0xaa64)` / `3.13.17` | `46851212e3a4fc1846086dc9c7be10aeb156320b1f68dfbd86eafa56a4b0d8b4` |
| Dart SDK | `...\scratch\stage\dart\dart-sdk\bin\dart.exe` | `arm64 (0xaa64)` / `3.11.5` | `7d3cb330a97afe6e45618b1ca7f509dd48a0d994f84f99cc5a90d945a6d140ce` |
| Flutter Archive | `...\scratch\dl\flutter_windows_3.44.9-stable.zip` | `3.44.9-stable` | `8ef1107d226654736755bc51b969d6bd46787ff0241650f942e774fb0ca7d0ac` |
| Android `adb.exe` | `...\scratch\stage\platform-tools\adb.exe` | `x86 (0x014c)` / `37.0.3` | `bae5ce98846b19caa74a34900850caa8b21d01976932b2ad83baeb5de5651aee` |
| Android `aapt2.exe` | `...\scratch\stage\android-sdk\build-tools\36.0.0\aapt2.exe` | `x64 (0x8664)` / `36.0.0` | `babf3122e515ddb954c5ac4669e085ce990536c035e3072de30127bddd6e3608` |
| `WindowsJobRunner.exe` | `vnext\native\windows-job-runner\bin\Release\net8.0\WindowsJobRunner.exe` | `arm64 (0xaa64)` / `net8.0` | `78845920fcee7c41490503e0ad01b202a36aefc827efd52dc98613c6b15f1ab6` |

### Workstation-2 Host Integrity Label Observation (`C:\project\MCP`)
- `C:\project\` and `C:\project\MCP\devspace-ultra-ws2` inherit `Mandatory Label\Low Mandatory Level:(I)(OI)(CI)(NW)`.
- When `.NET Framework 4.0` `shutdown-watcher-arm64.exe` is built inside `C:\project\MCP\devspace-ultra-ws2` and spawned from `node.exe`, Windows launches the Low-IL binary with `0x8007045A` (`2147943514` / `LIFECYCLE_GUARD_HELPER_FAILED:SELF_PROBE_FAILED`), causing 4 failures in `issue31-local-recovery-and-shutdown.test.ts` (`799 passed, 4 failed`).
- Per the hard guardrail prohibiting ACL changes, `C:\project\MCP` ACLs were left untouched. Instead, Workstation-2 acceptance was executed in an isolated Medium-Integrity clone (`...\scratch\ws2-repo`, locked at `95dbe2e0fad2074dcb75247b588871280fa8510b`), where `shutdown-watcher-arm64.exe` verified and passed all `24/24` Issue #31 tests and `803/803` full `vnext` tests.

Full P0 inventory and SHA-256 verification: [12-official-agent-untouched-and-p0-env.log](vnext/validation-evidence/logs/phase7-ws2/12-official-agent-untouched-and-p0-env.log).

---

## 2. Workstation-2 Independent Acceptance Matrix

| Scope / Check | Workstation-2 (`win11-arm64-node2`, `Node v24.18.0`) | Evidence Source |
| :--- | :--- | :--- |
| `vnext` TypeScript Build + `tsc --noEmit` + `dist/` sync | **PASS** (`tsc` exit `0`, `tsc --noEmit` exit `0`, zero semantic `dist/` drift) | [01-vnext-build-and-dist.log](vnext/validation-evidence/logs/phase7-ws2/01-vnext-build-and-dist.log) |
| Root `npm test` (`verify:ultra`) | **PASS** (syntax + `chat-swarm`, `browser-control`, `capability-runtime` `{"ok":true}`) | [02-root-verify-ultra.log](vnext/validation-evidence/logs/phase7-ws2/02-root-verify-ultra.log) |
| Full `vnext` Suite (`npm --prefix vnext test`) | **PASS** (`803` passed, `0` failed in Medium-IL isolated clone; note `C:\project\MCP` Low-IL observation above) | [03-vnext-run-all-tests.log](vnext/validation-evidence/logs/phase7-ws2/03-vnext-run-all-tests.log) |
| Issue #29 Regression Suite | **PASS** (`57` passed, `0` failed: `6` unit + `44` fencing + `7` daemon) | [04-issue29-windows-tests.log](vnext/validation-evidence/logs/phase7-ws2/04-issue29-windows-tests.log) |
| Issue #31 Regression Suite | **PASS** (`24` passed, `0` failed: `8` unit + `7` gateway + `9` local recovery/shutdown) | [05-issue31-windows-tests.log](vnext/validation-evidence/logs/phase7-ws2/05-issue31-windows-tests.log) |
| P1 Runner Management & Security Evidence E2E | **PASS** (`10` passed, `0` failed) | [06-p1-runner-management-e2e.log](vnext/validation-evidence/logs/phase7-ws2/06-p1-runner-management-e2e.log) |
| P1 R2 Cost Guard, Concurrency & Publication | **PASS** (`27 + 10 + 17 = 54` passed, `0` failed) | [07-p1-r2-cost-guard-concurrency.log](vnext/validation-evidence/logs/phase7-ws2/07-p1-r2-cost-guard-concurrency.log) |
| P2 Native ARM64 Runner (`run-phase4-local-acceptance.ps1`) | **BLOCKED** (`PASS=22, FAIL=0, BLOCKED=10`, exit `0`, `runId=47b5c6ab25984948bfa1019a8d7f1cd8`) | [phase4-local-arm64-acceptance-summary.json](vnext/validation-evidence/logs/phase7-ws2/phase4-arm64/phase4-local-arm64-acceptance-summary.json) |
| — Strict AppContainer (`strict_appcontainer`) | **BLOCKED** (`PASS=7, FAIL=0, BLOCKED=7`; Node/npm `11.16.0`/Python `3.13.17`/IPC/versions `PASS`; Git cwd/Java/Dart/Flutter/ADB/Gradle/APK `BLOCKED`) | [appcontainer-acceptance-report.json](vnext/validation-evidence/logs/phase7-ws2/phase4-arm64/appcontainer-acceptance-report.json) |
| — Job-Object Native ARM64 (`isolated_build`) | **BLOCKED** (`PASS=6, FAIL=0, BLOCKED=2`; Git `2.55.0`/Gradle+JDK21 `15186ms`/Dart/Flutter `3.44.9` analyze & `flutter test` `2/2` `5366ms`/javac+D8+jar `PASS`; `adb`/`aapt2` `BLOCKED`) | [job-object-acceptance-report.json](vnext/validation-evidence/logs/phase7-ws2/phase4-arm64/job-object-acceptance-report.json) |
| — R2 RCA Probes (`arm64-r2-rca-probes`) | **BLOCKED** (`PASS=2, FAIL=0, BLOCKED=1`; P0 DOS canon `BLOCKED`; P1 AC WS `PASS`; P2 compat emulation `PASS` non-native) | [p0-p1-p2-probes-report.json](vnext/validation-evidence/logs/phase7-ws2/phase4-arm64/p0-p1-p2-probes-report.json) |
| P2 Large Artifact Spool -> Gateway -> SHA-256 (`Node` + `workerd`) | **PASS** (`12 + 12 = 24` passed, `0` failed) | [08-p2-large-artifact-e2e.log](vnext/validation-evidence/logs/phase7-ws2/08-p2-large-artifact-e2e.log) |
| P3 Git Network (Loopback TLS Smart-HTTP Fixture) | **PASS** (`9` passed, `0` failed) | [10-p3-git-network-e2e.log](vnext/validation-evidence/logs/phase7-ws2/10-p3-git-network-e2e.log) |
| P3 Git Network (Live Public HTTPS TLS Remote) | **BLOCKED** (`MISSING_TEST_REPO_BRANCH_AND_SCOPED_TOKEN`; Build 28000 AppContainer git cwd also `BLOCKED`) | [10-p3-git-network-e2e.log](vnext/validation-evidence/logs/phase7-ws2/10-p3-git-network-e2e.log) |
| P4 Isolated Candidate Agent + Isolated Gateway Acceptance | **PASS** (Negative Security `3/3`, Registration `sessionId=39971aa1-...`, Heartbeat/Fencing, Runner Policy Selection, `WindowsJobRunner.exe` >16 MiB build -> Spool -> Gateway -> SHA-256, Drain/Resume gen `1->2`, Restart Recovery `newSession=8960d263-...`) | [11-p4-ws2-isolated-acceptance.log](vnext/validation-evidence/logs/phase7-ws2/11-p4-ws2-isolated-acceptance.log) |
| Official Production Agent (`devspace-ultra-139c5b9`) | **UNTOUCHED** (PIDs `46060`, `54172`, `54916`, `57140`, `57520` alive since `2026/12/7 16:19:40`) | [12-official-agent-untouched-and-p0-env.log](vnext/validation-evidence/logs/phase7-ws2/12-official-agent-untouched-and-p0-env.log) |

---

## 3. Runner Security Acceptance Reports (Workstation-2 Independent)

Generated and verified natively on Workstation-2 (`ws2-phase7-candidate`, never copied from Workstation-1):

1. **`isolated_build` (`win11-arm64-isolated-build`) — `ADMITTED` (`isFullSecuritySandbox: false`)**:
   - Report: [ws2-isolated-build-security-acceptance-report.json](vnext/validation-evidence/logs/phase7-ws2/ws2-isolated-build-security-acceptance-report.json)
   - `executableSha256`: `78845920fcee7c41490503e0ad01b202a36aefc827efd52dc98613c6b15f1ab6` (`WindowsJobRunner.exe`, `arm64`)
   - `policyFingerprint`: `fd70ed96ca4198e94927e4e050513eca50965f0a027075b7d39c4320c0566a92` (Workstation-2 candidate Agent policy fingerprint)
   - `counts`: `PASS=3, FAIL=0, BLOCKED=0` covering all 3 required negative security IDs (`job_dotnet_root_non_leakage`, `job_process_tree_drain`, `job_host_fallback_denied`).
2. **`strict_appcontainer` (`win11-arm64-strict-appcontainer`) — `BLOCKED`**:
   - Report: [ws2-strict-appcontainer-acceptance-report.json](vnext/validation-evidence/logs/phase7-ws2/ws2-strict-appcontainer-acceptance-report.json)
   - Remains `BLOCKED` on Workstation-2 Build `28000` ARM64 due to `\GLOBAL??` / `\Device\MountPointManager` missing `ALL APPLICATION PACKAGES` (`S-1-15-2-1`) and `x86`/`x64` Android binaries; zero global DACL/loopback/host-fallback workarounds applied.
3. **Evaluated Inventory Snapshot**: [ws2-runner-inventory-snapshot.json](vnext/validation-evidence/logs/phase7-ws2/ws2-runner-inventory-snapshot.json) (`policyRevision=2b97f969f17905f5c537bbe5fc6dcafe`).

---

## 4. Official Agent & Production Safeguards Evidence

- Live Official Agent (`devspace-ultra-139c5b9`) on Workstation-2 (`TESTPC`, `win11-arm64-node2`) remained completely untouched throughout acceptance:
  - `PID 54172` (`wscript.exe`, created `12/07/2026 16:19:40`)
  - `PID 54916` (`node.exe` `agent-daemon.js`, created `12/07/2026 16:19:40`)
  - `PID 57520` (`shutdown-watcher-arm64.exe --lifecycle-guard`, created `12/07/2026 16:19:42`)
  - `PID 57140` (`shutdown-watcher-arm64.exe`, created `12/07/2026 16:19:43`)
  - `PID 46060` (`node.exe` `agent-cli.js --supervised-recovery-delay-ms 0`, created `12/07/2026 16:19:44`)
- Scheduled Task `DevSpaceUltra_LocalAgent`: `State=Running`, `LastRun=12/07/2026 16:19:40`, `LastResult=267009`.
- Zero modifications to `C:\Users\testuser\AppData\Local\devspace-ultra-config`, `C:\Users\testuser\.devspace-ultra`, `C:\project\MCP` ACLs, global `\GLOBAL??` DACLs, loopback exemptions, or production Cloudflare Workers/DO/R2 resources. Zero CI workflows triggered, zero merges, zero deployments. Leftover `dsu-*` directories in `USERPROFILE`/`TEMP`: `0`.

---

## 5. Workstation-2 Capability Enablement vs Mandatory `BLOCKED` List

### Enableable Capabilities (Workstation-2, Explicit `isolated_build` Opt-In Required)
- **Control Plane & Reliability**: Gateway/DO session fencing, monotonic Drain/Resume (`admissionGeneration`), Restart recovery, Large Artifact `large-v1` R2 upload/replay/retention concurrency lock, Runner Security Evidence admission gate, Issue #29 & Issue #31 guarantees (in Medium-Integrity release directories; never deploy under Low-IL directories such as `C:\project\MCP`).
- **Workstation-2 `isolated_build` (`WindowsJobRunner.exe` ARM64, `isFullSecuritySandbox: false`)**:
  - Native ARM64 Node (`v24.18.0`), Python (`3.13.17`), Git (`2.55.0.windows.2`) worktree, Java 21 / Gradle (`9.9.3`), Dart (`3.11.5`), Flutter (`3.44.9` analyze & `flutter test` `2/2`), Android `javac`+`D8`+`jar` compilation, process tree drain, `DOTNET_ROOT` non-leakage, and controlled build -> Large Artifact Spool -> Gateway -> SHA-256 download.

### Capabilities That MUST Remain `BLOCKED`
1. **Workstation-2 `strict_appcontainer` for Git worktree, Gradle/JDK21, Dart, Flutter snapshot/test**: blocked by Windows 11 Build `28000` ARM64 `\GLOBAL??` / `\Device\MountPointManager` missing `S-1-15-2-1` (`P0_DOS_CANONICALIZATION_GLOBAL_NAMESPACE_DENIED`).
2. **Native ARM64 Android `adb.exe` (`x86`) & `aapt2.exe` (`x64`) APK packaging**: upstream binaries are non-ARM64; emulation (`compat-x86-x64-emulation-non-native`) must remain isolated and opt-in only.
3. **Live Public HTTPS TLS Git Network (`local:git_network`)**: blocked pending dedicated test repository, approved feature branch rule, and scoped `GIT_TEST_TOKEN`.
4. **Low-Integrity Execution Paths (e.g. `C:\project\MCP`)**: `.NET Framework 4.0` `shutdown-watcher-arm64.exe` fails self-probe (`0x8007045A`) when hosted under a Low Mandatory Level directory; production/candidate releases must reside under Medium-Integrity directories (`%LOCALAPPDATA%`).

---

## 6. Raw Evidence Logs & SHA-256 Manifest (Workstation-2)

Manifest file: [evidence-sha256.txt](vnext/validation-evidence/logs/phase7-ws2/evidence-sha256.txt) (all files UTF-8 LF `\n`, matching Git blob SHA-256 byte-for-byte):

| File | Bytes | SHA-256 |
| :--- | ---: | :--- |
| `01-vnext-build-and-dist.log` | 3162 | `568b10ffcdcc73909291e028f26a3d6197efc9dc43660231757e2050d545819b` |
| `02-root-verify-ultra.log` | 2305 | `8499616d498791838b0e1f3d0726ff736c218e7f3aea103c468f40b179781e4d` |
| `03-vnext-run-all-tests.log` | 23261 | `3349a030e36a94ee264ead3b9ab002daff83cd17601eb8e13d455cd36de482ea` |
| `04-issue29-windows-tests.log` | 2799 | `53f59b950e9f9e1bac1df849c7ad1bb58e9a4da6c3e1a856bcebd304d76a4304` |
| `05-issue31-windows-tests.log` | 1544 | `bafe6c88c1bd2e6d6def622e6b5da0565d7c98581e906490099d53fb83d361f6` |
| `06-p1-runner-management-e2e.log` | 50 | `64aab2fe165f7d177fc9efa357f878b6b5426d36ec1aeee6b5aea3087a0d95df` |
| `07-p1-r2-cost-guard-concurrency.log` | 3361 | `d5ac8c761d03403d6f1f83bec7f5107fcd8c26b70acaa013e5a0eb76f9024cca` |
| `08-p2-large-artifact-e2e.log` | 153 | `66b0c9ec130a9308845446bc80e922bec0a65586aa3b61e1939e240745eee36c` |
| `09-p2-phase4-local-arm64-acceptance.log` | 20289 | `d5bfe8f0c948a631fa59c408dcef57d0b0c64dae4ad70227aae354259f85da00` |
| `10-p3-git-network-e2e.log` | 3871 | `f1331dfa13ff73c3ca28f72f21b1ba47b9aba486e806a39753ba6c5754213dff` |
| `11-p4-ws2-isolated-acceptance.log` | 811 | `901a5031b9ee14c6136a9817d6cb5e376fbb5bd776e1e718a931b5cf7787fd41` |
| `12-official-agent-untouched-and-p0-env.log` | 6467 | `9935186f61ca0024adf9f16955fa207f2194a19c41efed5e9d890c0483caed0a` |
| `phase4-arm64/appcontainer-acceptance-report.json` | 2939 | `f0d9852142ef56afb7116597aafea29cbf631ce132943bea7cc89be9b69cdc37` |
| `phase4-arm64/flutter-test-raw.log` | 296 | `081490abc911012ef7d73e9437215b3626360c6aed342383e6fab21724f603b0` |
| `phase4-arm64/flutter-test-report.ndjson` | 1804 | `469e6f425d884d7efe5ec3061d157afef804677e24a5826fe3dee6a6b6075bad` |
| `phase4-arm64/flutter-test-summary.json` | 387 | `0210f8f7a52db9a430346e727acc3b9526ead046d20207729fcdb83472c5bdde` |
| `phase4-arm64/job-object-acceptance-report.json` | 2485 | `a3bfe8286b0a6329520326162f66172b42faa1b9f495ba5dafd89b67407217d3` |
| `phase4-arm64/p0-appcontainer-dos-canonicalization-rca.txt` | 7904 | `768b0a7a66bd3f6261e3a051d7946607aa4dc1361735c6ef9cd207f2ea9aabd9` |
| `phase4-arm64/p0-p1-p2-probes-report.json` | 1644 | `c3f65397debaff6853b09205d9a9d27ae50c40549545fa3354b5d8c12ff623fa` |
| `phase4-arm64/phase4-local-arm64-acceptance-summary.json` | 7530 | `a46066abcc990fbf29b844b0bdd54ba2a6168069a4c430bc8fb200541499ca01` |
| `ws2-isolated-build-security-acceptance-report.json` | 1286 | `50d8963c6f0155d4febe4e6df0b95f5ee6c8e1a61cc10bb24fd9c3c141e4715a` |
| `ws2-runner-inventory-snapshot.json` | 1908 | `f451ff42372172640ced4b94f1c344e80eeac67410c69fa44d8b211e53bd6481` |
| `ws2-strict-appcontainer-acceptance-report.json` | 3621 | `76ab531c7dfd92fcb2fd4b1a7998b90221d1db8130bf0af0681557c709f17863` |
