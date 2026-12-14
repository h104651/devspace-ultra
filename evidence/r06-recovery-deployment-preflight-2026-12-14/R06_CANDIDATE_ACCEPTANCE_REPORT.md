# Phase 8.3 — R06 Recovery & Deployment Preflight Candidate Report (`2026-12-14`)

- **Repository**: `h104651/devspace-ultra`
- **Candidate Branch**: `fix/vnext-recovery-deployment-preflight`
- **Base SHA (PR #28 HEAD)**: `469ae027747362e9c6d91467e12dc6008b981df5`
- **Production Release Baseline (Unmodified)**: `139c5b90b319e9a3e048fd2c83e7b217375717e9`
- **Verification Host**: `Workstation-1` (`win32/arm64`, Node `v22.24.0`, PE machine `0xaa64`)
- **Report Date**: `2026-12-14` (UTC+08:00)

---

## 1. Safety & Scope Guardrails

- Implemented in an isolated git worktree on branch `fix/vnext-recovery-deployment-preflight` branched from `469ae027747362e9c6d91467e12dc6008b981df5`.
- Did **not** modify `main`, PR #28 HEAD (`469ae027`), production release `139c5b9`, the existing registered dev directory (`feature/vnext-remote-gateway`), Cloudflare Worker deployments, Workstation-2, OAuth scopes/tokens, `ALLOW_RAW_SHELL`, or `projects.json`.
- Did **not** install or modify production Scheduled Tasks (`DevSpaceUltra_LocalAgent` remains untouched on `139c5b9`; `DevSpaceUltra_HealthMonitor` was tested only with disposable temporary task names in an isolated fixture and unregistered immediately in `finally`).
- **R05 Real Windows Restart & Shutdown / Cold Boot** remain **PENDING** pending explicit user authorization to interrupt local work.

---

## 2. Root Cause to Fix Mapping (F01 / F02 / F03)

| Defect | Root Cause | Permanent Candidate Fix | Key Files & Symbols |
|---|---|---|---|
| **F01: Backup Root Initialization & Preflight** | `defaultBackupRoot()` was only checked inside Case 3 `createBackupDirectories()` *after* Gateway preflight; `agent-daemon.js` Case 1 and `register-agent-task.ps1` never preflighted `backupRoot`; `ipc-private-acl.ps1 -Create` skipped existing inherited dirs (`AreAccessRulesProtected=False`). | Export shared `resolveBackupRoot(controlDir, env)`, `resolveServiceDirectories()`, and `assertSafeBackupRoot(backupRoot, createIfMissing)` in `recovery-transaction.js`. Enforce strict `IPC_ACL_INVALID_BACKUP_DIR` inside `acquireStartupOwnership` (after acquiring `lifecycleGuard` + `recovery.lock` and checking dead prior processes) for Case 1, Case 2, and Case 3 (before Gateway preflight). Add `preflight-service-dirs.js` (read-only by default; `--create-missing` in `register-agent-task.ps1` before touching Scheduled Task) and `ipc-private-acl.ps1 -CheckParentOnly` for non-existent dirs. Preserve `lockDir` `allowTrustedInherited` contract via `assertSafeLockDirectory()`. | `vnext/scripts/windows/recovery-transaction.js`, `vnext/scripts/windows/agent-daemon.js`, `vnext/scripts/windows/preflight-service-dirs.js`, `vnext/scripts/windows/ipc-security.js`, `vnext/scripts/windows/ipc-private-acl.ps1`, `vnext/scripts/windows/register-agent-task.ps1` |
| **F01 Migration Tool** | Operators lacked an explicit, auditable, non-recursive migration script for legacy inherited `devspace-ultra-backups`. | Add `migrate-private-dir-acl.ps1` requiring `-ConfirmMigrate` and `-LiteralPath`. Rejects reparse points/junctions, unsafe parents, untrusted owners (never runs `takeown` or `SetOwner`), untrusted Allow ACEs, any Deny ACEs, and missing current-user `FullControl`. Applies `SetAccessRuleProtection($true, $false)` + explicit trusted `FullControl` ACEs **non-recursively** to target Backup Root only, validates with Windows PowerShell 5.1 `ipc-private-acl.ps1`, preserves all child backup data byte-for-byte, and outputs before/after JSON audit evidence. | `vnext/scripts/windows/migrate-private-dir-acl.ps1` |
| **F02: Health Monitor Diagnostic Blindspot** | `ipc-control.js` only loaded `lastKnownHealth` / `recoveryDiagnostic` when `!fs.existsSync(controlPath)`; during Case 3 failure, prior `control.json` exists (`IPC_OWNER_NOT_LIVE`), hiding `FAIL_CLOSED` / `IPC_ACL_INVALID_BACKUP_DIR` and causing `monitor-agent-health.js` to classify as `PENDING / STATUS_UNVERIFIED` for 5 minutes. | Update `ipc-control.js` to attach verified `lastKnownHealth`, `recoveryDiagnostic`, and safe non-secret `ownerContext` when `IPC_OWNER_NOT_LIVE` (after verifying control/owner ACLs, size, schema, `deviceId`, and filtering out stale diagnostics predating `control.startedAt` or newer `lastKnownHealth`). Enrich `writeRecoveryDiagnostic()` with `bootEpochFingerprint` and `attemptInstanceId`. Update `monitor-agent-health.js` (`validateHistoricalHealth`, `validateRecoveryDiagnostic`, `classifyHealth`) to classify genuine current `IPC_OWNER_NOT_LIVE` + `FAIL_CLOSED` as immediate `ALERT` with exact reason, while rejecting mismatched `deviceId`, mismatched `bootEpochFingerprint`, mismatched `attemptInstanceId`/`previousInstanceId`, stale timestamps, corrupt/oversized/untrusted-ACL files, and never letting historical diagnostics override a healthy `HEARTBEAT_ACK` session. Monitor remains strictly read-only. | `vnext/scripts/windows/ipc-control.js`, `vnext/scripts/windows/monitor-agent-health.js`, `vnext/scripts/windows/recovery-transaction.js` |
| **F03: Health Monitor Deployment Integrity** | Deployment SOP lacked explicit Backup Root preflight/migration steps, Task/Release alignment checks for Health Monitor, legacy Desktop path guards, and execution/state verification beyond `LastTaskResult`. | Add `Assert-NoLegacyDesktopPath` and `Assert-HealthMonitorTask` in `service-common.ps1`. Update `register-health-monitor-task.ps1` to run read-only `preflight-service-dirs.js`, validate alignment with `DevSpaceUltra_LocalAgent` if present, and emit `monitor-agent-health.js` SHA-256 while retaining `-ConfirmInstall`, `-RunLevel Limited`, and zero auto-replacement/start/force flags. Add read-only `verify-health-monitor.ps1` validating preflight, task alignment, real execution (`LastRunTime` + `.monitor-health.json` `recordedAt`), `HEALTHY` / `EXPECTED_STOP` / `PENDING` / `ALERT` distinction, and explicit non-reliance on `LastTaskResult = 0`. Update `vnext/docs/WINDOWS_SERVICE_SOP.md`. | `vnext/scripts/windows/service-common.ps1`, `vnext/scripts/windows/register-health-monitor-task.ps1`, `vnext/scripts/windows/verify-health-monitor.ps1`, `vnext/docs/WINDOWS_SERVICE_SOP.md` |

---

## 3. Affected Candidate Files

### Modified Files (13)
- `vnext/docs/WINDOWS_SERVICE_SOP.md`
- `vnext/scripts/windows/agent-daemon.js`
- `vnext/scripts/windows/ipc-control.js`
- `vnext/scripts/windows/ipc-private-acl.ps1`
- `vnext/scripts/windows/ipc-security.js`
- `vnext/scripts/windows/monitor-agent-health.js`
- `vnext/scripts/windows/recovery-transaction.js`
- `vnext/scripts/windows/register-agent-task.ps1`
- `vnext/scripts/windows/register-health-monitor-task.ps1`
- `vnext/scripts/windows/service-common.ps1`
- `vnext/tests/run-all-tests.ts`
- `vnext/tests/run-issue31-windows-tests.ts`
- `vnext/tests/unit/windows-service-standardization.test.ts`

### New Files (5 Code/Test + Evidence Artifacts)
- `vnext/scripts/windows/migrate-private-dir-acl.ps1`
- `vnext/scripts/windows/preflight-service-dirs.js`
- `vnext/scripts/windows/verify-health-monitor.ps1`
- `vnext/tests/integration/r06-recovery-deployment-preflight.test.ts`
- `vnext/tests/run-r06-windows-tests.ts`

*(Zero modifications to `vnext/src/**` or `vnext/dist/**`; `dist` parity verified with `git diff --exit-code` = `0`.)*

---

## 4. Test Matrix & Observed Results (Native `win32/arm64` Node `v22.24.0` / `v22.23.2`)

| Suite / Check | Result | Raw Log |
|---|---|---|
| Root `npm run build` (`verify:ultra`) & `npm pack --dry-run` | **PASS** (419 tarball files, 0 errors) | `evidence/raw-logs/r06-root-build-and-pack-2026-12-14.log` |
| `vnext` `npm run build` (`tsc`) & 8-file `dist` parity check | **PASS** (`DIST_PARITY_EXIT=0`) | `evidence/raw-logs/r06-arm64-and-ps-parity-2026-12-14.json` |
| PowerShell Parser AST check (`vnext/scripts/windows/*.ps1`, 14 scripts) | **14/14 PASS** (0 parse errors) | `evidence/raw-logs/r06-arm64-and-ps-parity-2026-12-14.json` |
| `vnext` `npm run test:unit` (17 suites) | **301 passed, 0 failed** | `evidence/raw-logs/r06-vnext-unit-and-security-2026-12-14.log` |
| `vnext` `npm run test:security` (4 suites, incl. OAuth 20/20) | **39 passed, 0 failed** | `evidence/raw-logs/r06-vnext-unit-and-security-2026-12-14.log` |
| `vnext` `npm run test:integration` (25 suites, incl. Cloudflare DO/R2 & Windows Daemon) | **408 passed, 0 failed** | `evidence/raw-logs/r06-vnext-integration-2026-12-14.log` |
| `vnext` remaining E2E/Runner/OAuth suites (`large-artifact`, `git-network`, `runner-mgmt`, `oauth`) | **51 passed, 0 failed** (31 unique non-OAuth + 20 OAuth) | `evidence/raw-logs/r06-vnext-e2e-runner-oauth-2026-12-14.log` |
| `npx ts-node tests/run-issue29-windows-tests.ts` | **57 passed, 0 failed** (`WindowsServiceStandardization` 6, `ConnectionLifecycleFencing` 44, `WindowsServiceDaemon` 7) | `evidence/raw-logs/r06-issue29-windows-tests-2026-12-14.log` |
| `npx ts-node tests/run-issue31-windows-tests.ts` | **30 passed, 0 failed** (`Issue31Boot` 8, `Issue31Gateway` 7, `Issue31LocalRecovery` 9, `R06` 6) | `evidence/raw-logs/r06-issue31-windows-tests-2026-12-14.log` |
| `npx ts-node tests/run-r06-windows-tests.ts` (final post-parity run) | **20 passed, 0 failed** (`WindowsServiceStandardization` 6, `Issue31Boot` 8, `R06` 6) | `evidence/raw-logs/r06-windows-tests-2026-12-14.log` |
| **Unique `run-all-tests.ts` Total (all 53 suites)** | **809 passed, 0 failed** | Sum across all 53 unique suites above |
| **R05-A / R05-B Hardware Windows Restart & Cold Boot** | **PENDING** | Awaiting explicit user interruption approval |

---

## 5. Security Boundary Non-Regression Evidence

1. **No Validator Relaxation**: `ipc-private-acl.ps1` retains strict `AreAccessRulesProtected = $true`, trusted SID allowlist (`currentUser`, `S-1-5-18`, `S-1-5-32-544`), zero untrusted Allow ACEs, zero current-user Deny ACEs, zero reparse points, and parent replacement-permission checks. `-CheckParentOnly` fails if the target path already exists and is never combined with `-Create`.
2. **No Automatic ACL Rewrite or Ownership Takeover**: `agent-daemon.js`, `recovery-transaction.js`, and `preflight-service-dirs.js` fail closed with `IPC_ACL_INVALID_BACKUP_DIR` on existing invalid `backupRoot`. `migrate-private-dir-acl.ps1` requires `-ConfirmMigrate`, aborts on untrusted owners/ACEs/Deny ACEs/reparse points/unsafe parents, and never calls `takeown`, `SetOwner`, or `-Recurse`.
3. **`lockDir` Compatibility Preserved**: `assertSafeLockDirectory()` retains `allowTrustedInherited: true`; verified in `R06-02/03/07/09` and `preflight-service-dirs.js`.
4. **Ownership & Lifecycle Guard Preserved**: `acquireStartupOwnership` checks `backupRoot` only after acquiring the OS `lifecycleGuard` and `recovery.lock` and verifying prior processes are absent (`R06-11` proves a blocked contender never creates `backupRoot` or overwrites `recovery-diagnostic.json`).
5. **Adversarial F02 Protection**: Verified in unit tests and `R06-10` that `ipc-control.js` and `monitor-agent-health.js` reject mismatched `deviceId`, mismatched `bootEpochFingerprint`, stale diagnostics predating `control.startedAt` or `lastKnownHealth` or `HEALTHY`, corrupt JSON, >8192-byte files, and untrusted ACLs on `.recovery-diagnostic.json`, while healthy `HEARTBEAT_ACK` sessions are never overridden and the monitor makes zero state mutations.

---

## 6. Legacy Upgrade & Rollback Compatibility Analysis

- **Upgrade from `139c5b9` or `469ae027` (`PR #28`)**:
  - Hosts with pre-existing `%LOCALAPPDATA%\devspace-ultra-backups` having inherited ACL (`AreAccessRulesProtected=False`, trusted owner/ACEs) will be caught upfront by `preflight-service-dirs.js` inside `register-agent-task.ps1` *before* replacing `DevSpaceUltra_LocalAgent`.
  - Operator runs `migrate-private-dir-acl.ps1 -LiteralPath "$env:LOCALAPPDATA\devspace-ultra-backups" -ConfirmMigrate -AuditOutputPath <path>` to harden ONLY the Backup Root DACL non-recursively while preserving all child `pre-*` / `prod-*` / `reboot-recovery-*` backups byte-for-byte.
  - Existing `agent-locks`, `agent-control`, `.env`, and `projects.json` remain fully compatible (`lockDir` inherited-ACL compatibility preserved).
- **Rollback to `139c5b9`**:
  - Run `stop-agent.ps1` (clean IPC shutdown -> `health.json` `version: 1`, `phase: STOPPED`, `reason: OPERATOR_STOP`, zero residual locks).
  - Switch `service-config.json` `releaseDir` back to `139c5b9` and run `register-agent-task.ps1 -ReplaceExisting` + `start-agent.ps1`.
  - `139c5b9` continues to accept the hardened Protected DACL on `%LOCALAPPDATA%\devspace-ultra-backups` (`AreAccessRulesProtected=True`) cleanly on both normal startup and Case 3 recovery.

---

## 7. Production Health Monitor Installation & Acceptance Plan (Post-Review)

*(Not executed in this phase per guardrail.)*

1. After ChatGPT approves this candidate and final merged release is deployed on Workstation-1:
   - Confirm `DevSpaceUltra_LocalAgent` is registered against the approved release directory (zero legacy Desktop paths).
   - Run read-only `preflight-service-dirs.js --service-config <path> --json` and verify `ok: true` for `controlDir`, `lockDir`, and `backupRoot`.
2. Register `DevSpaceUltra_HealthMonitor` with explicit operator approval:
   - `powershell -NoProfile -ExecutionPolicy Bypass -File "<ApprovedLauncherDir>\register-health-monitor-task.ps1" -ConfirmInstall`
3. Wait >= 70 seconds for at least one scheduled 1-minute execution, then run:
   - `powershell -NoProfile -ExecutionPolicy Bypass -File "<ApprovedLauncherDir>\verify-health-monitor.ps1" -RequireExecuted -RequireHealthy -Json`
4. Verify in JSON output:
   - `agentTask` & `monitorTask` both reference `<ApprovedLauncherDir>` / `<ApprovedReleaseDir>`.
   - `monitorTask.hasExecuted === true` and `monitorRecord.ageSeconds <= 180`.
   - `monitorRecord.phase === 'HEALTHY'` (`RECENT_GATEWAY_ACK`) and `ipcOk === true`.
   - Confirm negative states (`EXPECTED_STOP`, `PENDING`, `ALERT`) are explicitly distinguished via `.monitor-health.json` and `ipc-control.js status` rather than `LastTaskResult` alone.
5. With explicit user interruption approval, execute **R05-A** (Windows Restart) and **R05-B** (Shutdown / Cold Boot) and verify automatic Case 3 `COMMITTED` recovery plus `verify-health-monitor.ps1 -RequireExecuted -RequireHealthy`.
