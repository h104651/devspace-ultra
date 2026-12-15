# Workstation-2 — W2-06 Final R3 Independent Native Acceptance Report (`2026-12-14` / `2026-12-15`)

- **Repository**: `h104651/devspace-ultra`
- **Candidate Branch**: `fix/vnext-recovery-deployment-preflight`
- **Exact Candidate SHA (Detached HEAD)**: `b7f676ce26374dfba64e978650f26926fa7b2d70`
- **Isolated Medium-IL Worktree**: `C:\Users\testuser\.gemini\antigravity\brain\cfcce7c1-6b85-4acc-a208-ab25e4d6ba7f\scratch\r06-verify` (detached HEAD, `0` tracked diffs)
- **Workstation / Host**: `Workstation-2` (`TESTPC`, `OEMBDC Product`)
- **Native ARM64 Environment**:
  - **OS**: `Microsoft Windows 11 Pro` (`10.0.28000`, Build `28000`, `ARM 64-bit Processor`)
  - **Node.js**: `v24.18.0` (`win32/arm64`, PE Machine `0xaa64`)
  - **PowerShell**: `5.1.28000.2804` (Windows PowerShell) & `7.7.0` (`pwsh`)
  - **Native Helper**: `shutdown-watcher-arm64.exe` (compiled via `.NET FrameworkArm64\v4.0.30319\csc.exe`, PE Machine `0x014c` `/platform:anycpu`, SHA-256 `0aefad13d8ebc6cd3ce209872c022eae84e5265a373d733f847d0585e50ab958`, `sourceSha256=6091087304a67cee615cb8f9f9096584cc7edceea1e5d839830f283073d000d4`)
- **Device ID**: `win11-arm64-node2`
- **Production Agent (Untouched)**: `139c5b90b319e9a3e048fd2c83e7b217375717e9` (`C:\Users\testuser\AppData\Local\devspace-ultra-139c5b9\vnext`)
- **Evidence Branch**: `evidence/ws2-recovery-acceptance-2026-12-14`

---

## 1. Guardrails & Scope Compliance

- Verified R3 candidate strictly on detached HEAD `b7f676ce26374dfba64e978650f26926fa7b2d70` inside the existing Medium-IL isolated worktree (`r06-verify`); did **not** modify R3 candidate source, `main`, PR #28, or `fix/vnext-recovery-deployment-preflight`.
- Did **not** develop R4, trigger CI, deploy Cloudflare Workers, upgrade formal Agent `139c5b9`, install formal Health Monitor Scheduled Task, reboot/shut down Windows (`W2-07` remains **PENDING** user authorization post-release), or expand MCP permissions.
- Confirmed `0` leftover `dsu-*` directories under `C:\Users\testuser` and `0` leftover `DevSpaceUltra_R06_Test*` Scheduled Tasks after all test suites completed.

---

## 2. W2-06 Acceptance Matrix (vs. WORK1 Baseline)

| Item | WORK1 Reference | Workstation-2 Result | Exit Code | Evidence Log |
|---|---|---|---|---|
| **Root Build / Pack** (`npm run build` / `npm pack --dry-run`) | PASS | **PASS** (`verify:ultra` + `devspace-ultra-0.3.0.tgz`, `419` files) | `0` / `0` | [`ws2-r06-r3-root-build-and-pack-2026-12-14.log`](../raw-logs/ws2-r06-r3-root-build-and-pack-2026-12-14.log) |
| **vNext Build** (`npm run build` / `tsc`) | PASS | **PASS** | `0` | [`ws2-r06-r3-vnext-build-and-parity-2026-12-14.json`](../raw-logs/ws2-r06-r3-vnext-build-and-parity-2026-12-14.json) |
| **Dist Parity** (`git diff --exit-code -- dist`) | PASS | **PASS** (`distParityExitCode = 0`) | `0` | [`ws2-r06-r3-vnext-build-and-parity-2026-12-14.json`](../raw-logs/ws2-r06-r3-vnext-build-and-parity-2026-12-14.json) |
| **PowerShell AST** (`vnext/scripts/windows/*.ps1`) | 14/14 | **PASS (`14/14`, `0` parse errors)** | `0` | [`ws2-r06-r3-arm64-and-ps-parity-2026-12-14.json`](../raw-logs/ws2-r06-r3-arm64-and-ps-parity-2026-12-14.json) |
| **Native ARM64 Shutdown Watcher** (`provision-native-helper.ps1 -Arch arm64`) | PASS | **PASS** (build + `-VerifyOnly` + `--probe-creation-filetime` verified) | `0` | [`ws2-r06-r3-arm64-and-ps-parity-2026-12-14.json`](../raw-logs/ws2-r06-r3-arm64-and-ps-parity-2026-12-14.json) |
| **R06 Windows Tests** (`npx ts-node tests/run-r06-windows-tests.ts`) | 24/24 | **PASS (`24/24`, `0` failed)** | `0` | [`ws2-r06-r3-windows-tests-2026-12-14.log`](../raw-logs/ws2-r06-r3-windows-tests-2026-12-14.log) |
| **Issue #29** (`npx ts-node tests/run-issue29-windows-tests.ts`) | 57/57 | **PASS (`57/57`, `0` failed)** | `0` | [`ws2-r06-r3-issue29-windows-tests-2026-12-14.log`](../raw-logs/ws2-r06-r3-issue29-windows-tests-2026-12-14.log) |
| **Issue #31** (`npx ts-node tests/run-issue31-windows-tests.ts`) | 34/34 | **PASS on retry (`34/34`, `0` failed)** *(Note 1)* | `0` *(initial `1`)* | [`ws2-r06-r3-issue31-windows-tests-retry-2026-12-14.log`](../raw-logs/ws2-r06-r3-issue31-windows-tests-retry-2026-12-14.log) / [`ws2-r06-r3-issue31-windows-tests-2026-12-14.log`](../raw-logs/ws2-r06-r3-issue31-windows-tests-2026-12-14.log) |
| **`run-all-tests.ts`** (`npx ts-node tests/run-all-tests.ts`) | 813/813 | **PASS (`813/813`, `0` failed)** | `0` | [`ws2-r06-r3-run-all-tests-2026-12-14.log`](../raw-logs/ws2-r06-r3-run-all-tests-2026-12-14.log) |
| **Test Suites** | 53/53 | **PASS (`53/53` suites executed & passed)** | `0` | [`ws2-r06-r3-run-all-tests-2026-12-14.log`](../raw-logs/ws2-r06-r3-run-all-tests-2026-12-14.log) |

> **Note 1 (Full Transparency on Issue #31 Initial Run)**: In the initial run of `run-issue31-windows-tests.ts` (`33/34`, `EXIT_CODE=1`), `Test6-F01` failed at `issue31-local-recovery-and-shutdown.test.ts:929` (`Shutdown watcher clean stop must remove empty mailbox`) because `agent-daemon.js` logged `[DAEMON][FAIL_CLOSED] IPC_CONTROL_PUBLISH_FAILURE` 4ms before `[DAEMON][OS_SHUTDOWN]` during the concurrent `control.json` read/rename window in `Test6-F01` (`writeControlFile()` vs `fs.readFileSync(controlPath)`), causing `failClosed`'s `cleanupAndExit` to set `exiting = true` before `OS_SHUTDOWN` could invoke `tryCleanOwnEmptyMailbox()`. Immediate rerun of `run-issue31-windows-tests.ts` passed `34/34` (`EXIT_CODE=0`), and `Integration: Issue #31 Local Recovery Transaction & Shutdown` (`9 tests`) also passed inside the full `run-all-tests.ts` run (`53/53` suites, `813/813` tests, `EXIT_CODE=0`). R3 candidate source was kept strictly unmodified.

---

## 3. R3 B03 & B04 Regression Coverage Verification (All 10 Required Scenarios Passed)

Executed via `runR06RecoveryDeploymentPreflightTests` (`10/10` passed in both `run-r06-windows-tests.ts` and `run-all-tests.ts`, and `runWindowsServiceStandardizationUnitTests` `6/6` passed):

| # | Required R3 Regression Scenario | Test Case & Observed Verification |
|---|---|---|
| 1 | Real Case 3 safe degradation without Journal / Recovery Lock | `R06-03` & `R06-R3-B03` (Part A): Case 3 `IPC_ACL_INVALID_BACKUP_DIR` fails before `recovery-journal.json` creation and releases `recovery.lock`; `recovery-diagnostic.json` preserved on disk; `monitor-agent-health.js` degrades safely to `PENDING` (`IPC_OWNER_NOT_LIVE`, exit `0`) and escalates to `ALERT` (`IPC_OWNER_NOT_LIVE`, exit `1`) after `ALERT_AFTER_MS` (`300000` ms). |
| 2 | Same Boot, different Attempt rejection | `R06-R3-B03` (Parts B & E): Same `bootEpochFingerprint` + same `previousInstanceId` + different `attemptInstanceId` (both unanchored and anchored via `recovery.lock`) is rejected by `ipc-control.js` (`recoveryDiagnostic: undefined`) and `monitor-agent-health.js` (`PENDING` / `IPC_OWNER_NOT_LIVE`, exit `0`). |
| 3 | Recovery Context Boot / Timestamp validation | `R06-R3-B03` (Part C): Mismatched `bootIdentity.bootEpochFingerprint` in `recovery.lock` and future `createdAt` (`recoveryContext.startedAt > diag.recordedAt`) in `recovery-journal.json` are both rejected (`recoveryDiagnostic: undefined`, monitor `PENDING`). |
| 4 | Correct Attempt Anchor | `R06-R3-B03` (Parts D1 & D2): Matching `expectedAttemptInstanceId` anchored via both `recovery.lock` and `recovery-journal.json` with valid boot & time baseline surfaces exact `GATEWAY_RECOVERY_DENIED` (`ALERT`, exit `1`); corrupt journal falls back safely to `PENDING`. |
| 5 | Immutable Pre-Mutation Audit | `R06-B04`: `migrate-private-dir-acl.ps1` refuses pre-existing target or `.pre-mutation` / `.error` sibling files, refuses untrusted ACL / Deny ACE / reparse point audit paths before `Set-Acl`, and persists `<stem>.pre-mutation<ext>` (`PRE_MUTATION_AUDIT_PERSISTED`) before mutating ACL. |
| 6 | Final Audit partial write failure | `R06-B04` (Part 7A): Injected mid-stream failure after 32 bytes (`SIMULATED_PARTIAL_FINAL_AUDIT_WRITE`) leaves `VALIDATOR_VERIFIED`, `aclMutated=true`, `auditCommitted=false`, `operatorReconciliationRequired=true`, removes partial `.tmp-audit-*` stage file, writes `.error.json`, and keeps final audit absent. |
| 7 | Final Audit commit failure | `R06-B04` (Part 7B): Concurrent pre-existing target at commit (`[IO.File]::Move`) preserves `'existing-final-sentinel'` untouched, sets `auditCommitted=false`, `operatorReconciliationRequired=true`, and writes `.error.json`. |
| 8 | Error Audit write failure | `R06-B04` (Part 7C): Injected `SIMULATED_FINAL_WRITE_FAIL` + `SIMULATED_ERROR_AUDIT_WRITE_FAIL` reports `errorAuditWriteError` and `auditCommitted=false` without mutating or removing `.pre-mutation.json`. |
| 9 | Original Pre-Mutation Audit Bytes / SHA-256 invariance | `R06-B04` (Parts 7A, 7B, 7C): `Buffer.compare` against `.pre-mutation.json.snap` equals `0` and SHA-256 equals `preMutationAuditSha256` across all failure paths. |
| 10 | Clean ACL Migration & Idempotency | `R06-B04` (Part 8–10): Clean run achieves `AUDIT_COMMITTED` (`stateHistory` 6 stages), preserves child file SHA-256 and already-protected child directory SDDL, and second run is idempotent (`alreadyProtected=true`, `aclMutated=false`, `migrated=false`, `validatorVerified=true`, `auditCommitted=true`). |

---

## 4. Production Agent `139c5b9` & Read-Only MCP Verification

- **Live Process & Gateway Health** ([`ws2-prod-139c5b9-health-and-cleanliness-2026-12-14.json`](../raw-logs/ws2-prod-139c5b9-health-and-cleanliness-2026-12-14.json)):
  - `ipc-control.js status --json` exited `0`: `deviceId=win11-arm64-node2`, `instanceId=62d14cc9cd7272f210b4350f7bc94958`, `daemonPid=16156`, `agentPid=26932`, `uptimeMs=59074157` (>16.4 hours continuous uptime), `gatewayConnection.state=HEARTBEAT_ACK` (`recentAck=true`, `ageMs=1743`), `consecutiveRapidExits=0`, `recoveryPendingCommit=false`.
  - Backup Root `C:\Users\testuser\AppData\Local\devspace-ultra-backups` passes `139c5b9` `ipc-private-acl.ps1 -Kind Directory` with exit `0`.
  - Scheduled Tasks: only `DevSpaceUltra_LocalAgent` exists (`0` Health Monitor tasks, `0` test tasks).
- **Read-Only MCP Permissions Unchanged** ([`ws2-prod-139c5b9-readonly-verify-2026-12-14.json`](../raw-logs/ws2-prod-139c5b9-readonly-verify-2026-12-14.json)):
  - `ALLOW_RAW_SHELL=false`.
  - All 3 configured projects (`mcp-newpc-smoke`, `sandbox`, `astor-tuneup-nextgen`) remain `{ read: true, write: false, test: false, build: false, hostExecution: false }`.
  - `139c5b9` `TaskExecutor` check: `8/8` `local:read` capabilities passed (`positiveOk=true`); `7/7` write/patch/mkdir/test/build/raw_shell/path-escape operations denied fail-closed (`allNegativeDenied=true`).

---

## 5. Artifact Index

- [`W2-06_FINAL_R3_ACCEPTANCE_REPORT.md`](W2-06_FINAL_R3_ACCEPTANCE_REPORT.md)
- [`WORKSTATION2_RECOVERY_ACCEPTANCE_REPORT.md`](WORKSTATION2_RECOVERY_ACCEPTANCE_REPORT.md)
- [`SHA256SUMS.json`](SHA256SUMS.json)
- [`MANIFEST.sha256`](MANIFEST.sha256)
- [`../raw-logs/ws2-r06-r3-root-build-and-pack-2026-12-14.log`](../raw-logs/ws2-r06-r3-root-build-and-pack-2026-12-14.log)
- [`../raw-logs/ws2-r06-r3-vnext-build-and-parity-2026-12-14.json`](../raw-logs/ws2-r06-r3-vnext-build-and-parity-2026-12-14.json)
- [`../raw-logs/ws2-r06-r3-arm64-and-ps-parity-2026-12-14.json`](../raw-logs/ws2-r06-r3-arm64-and-ps-parity-2026-12-14.json)
- [`../raw-logs/ws2-r06-r3-windows-tests-2026-12-14.log`](../raw-logs/ws2-r06-r3-windows-tests-2026-12-14.log)
- [`../raw-logs/ws2-r06-r3-issue29-windows-tests-2026-12-14.log`](../raw-logs/ws2-r06-r3-issue29-windows-tests-2026-12-14.log)
- [`../raw-logs/ws2-r06-r3-issue31-windows-tests-2026-12-14.log`](../raw-logs/ws2-r06-r3-issue31-windows-tests-2026-12-14.log)
- [`../raw-logs/ws2-r06-r3-issue31-windows-tests-retry-2026-12-14.log`](../raw-logs/ws2-r06-r3-issue31-windows-tests-retry-2026-12-14.log)
- [`../raw-logs/ws2-r06-r3-run-all-tests-2026-12-14.log`](../raw-logs/ws2-r06-r3-run-all-tests-2026-12-14.log)
- [`../raw-logs/ws2-prod-139c5b9-health-and-cleanliness-2026-12-14.json`](../raw-logs/ws2-prod-139c5b9-health-and-cleanliness-2026-12-14.json)
- [`../raw-logs/ws2-prod-139c5b9-readonly-verify-2026-12-14.json`](../raw-logs/ws2-prod-139c5b9-readonly-verify-2026-12-14.json)
