# R06 Candidate R2 — Consolidated Independent Review Closure Report (`2026-12-14`)

- **Repository**: `h104651/devspace-ultra`
- **Target Branch**: `fix/vnext-recovery-deployment-preflight`
- **Prior Candidate (R1)**: `1bac860c1a1e498f20903061504e35f414992818`
- **Original PR #28 HEAD**: `469ae027747362e9c6d91467e12dc6008b981df5`
- **Main (Unmodified)**: `69478da115b81d13d0deecbbba39eacf48bdcbe5`
- **Production Release (Unmodified)**: `139c5b90b319e9a3e048fd2c83e7b217375717e9`
- **Host**: `Workstation-1` (`win32/arm64`, Node `v22.24.0`, PE `0xaa64`)

---

## 1. B01 — Evidence Integrity Root Cause & Remediation

- **Root Cause**: The Windows workstation uses `core.autocrlf=true`, while `evidence/**` lacked a scoped `.gitattributes` `-text` rule (present in `vnext/validation-evidence/logs/phase8/.gitattributes` but missing from `evidence/`). All 9 R1 files had no UTF-8 BOM (`wtBom=false`). Five files had zero `CRLF` sequences when hashed (`r06-issue29`, `r06-vnext-e2e-runner-oauth`, `r06-vnext-integration`, `r06-vnext-unit-and-security`, `R06_CANDIDATE_ACCEPTANCE_REPORT.md`), so their Git blobs matched. The 4 mismatched files contained `CRLF` or mixed `CRLF+LF` lines when `SHA256SUMS.json` was hashed from the working tree before `git add` stripped `\r` (`CR`) during blob creation:
  1. `r06-arm64-and-ps-parity-2026-12-14.json`: Manifest `1354` bytes (65 CRLF + 1 LF) -> Git blob `1289` bytes (66 LF; `-65` CR bytes).
  2. `r06-issue31-windows-tests-2026-12-14.log`: Manifest `4217` bytes (56 CRLF + 9 LF) -> Git blob `4161` bytes (65 LF; `-56` CR bytes).
  3. `r06-root-build-and-pack-2026-12-14.log`: Manifest `24597` bytes (1 CRLF + 448 LF) -> Git blob `24596` bytes (449 LF; `-1` CR byte).
  4. `r06-windows-tests-2026-12-14.log`: Manifest `2881` bytes (51 CRLF) -> Git blob `2830` bytes (51 LF; `-51` CR bytes).
- **Fix**:
  - Added scoped `evidence/.gitattributes` (`*.log`, `*.txt`, `*.json`, `*.ndjson`, `*.md`, `*.sha256` with `-text`).
  - Preserved all 9 R1 evidence files at their exact `1bac860` Git blob bytes without deletion or falsification.
  - Rebuilt `evidence/r06-recovery-deployment-preflight-2026-12-14/SHA256SUMS.json` and `MANIFEST.sha256` directly from `git cat-file blob` staged bytes.
  - Created `evidence/r06-r2-review-closure-2026-12-14/SHA256SUMS.json` and `MANIFEST.sha256` for all R2 artifacts directly from `git cat-file blob` staged bytes.

## 2. B02–B04 Closure Summary

- **B02 (`vnext/scripts/windows/verify-health-monitor.ps1`, `monitor-agent-health.js`)**:
  - `monitor-agent-health.js` now writes `releaseDir`, `configDir`, `bootEpochFingerprint`, `daemonPid`, `instanceId`, and `agentPid` into `.monitor-health.json` (and resets stale `previous` state across release/config upgrades).
  - `verify-health-monitor.ps1 -RequireHealthy` now enforces live `ipc-control.js status` success, `Assert-ServiceStatus -RequireWorker`, `isTerminating === false`, fresh `HEARTBEAT_ACK` (`recentAck === true`, `0 <= ageMs <= 45000`, valid `lastAckAt`), non-expired `monitorRecord`, release/config/session/daemon/boot correlation, and rejects future timestamps (`>60s` skew) on both `LastRunTime` and `recordedAt` as well as stale `LastRunTime`/unmatched `LastTaskResult`. Remains strictly read-only.
- **B03 (`vnext/scripts/windows/recovery-transaction.js`, `ipc-control.js`, `monitor-agent-health.js`)**:
  - `recovery-transaction.js` propagates `previousInstanceId` and `attemptInstanceId` consistently across Case 2 / Case 3 `abortStartup`, `commitRecoveryJournal`, and `failCloseRecoveryJournal`.
  - `ipc-control.js` reads verified `.daemon.lock`, `.recovery-journal.json`, and `.recovery.lock` to expose `ownerContext` and `recoveryContext` (`expectedAttemptInstanceId`, `expectedPreviousInstanceId`) and filters out mismatched/stale diagnostics.
  - `monitor-agent-health.js` `run()` passes `requireAttemptCorrelation: true`, `expectedAttemptInstanceId`, and `expectedPreviousInstanceId` into `classifyHealth()` / `validateRecoveryDiagnostic()`, rejecting missing attempt/previous linkage, unrelated attempts under the same boot, missing `recordedAt`, and ambiguous diagnostics without `ownerContext`/`recoveryContext` (falling back to generic `PENDING` / `DAEMON_UNAVAILABLE` / `IPC_OWNER_NOT_LIVE`), while always prioritizing live `HEALTHY` sessions.
- **B04 (`vnext/scripts/windows/migrate-private-dir-acl.ps1`)**:
  - Implemented explicit auditable state machine: `PRECHECK_VERIFIED` -> `PRE_MUTATION_AUDIT_PERSISTED` -> `ACL_MUTATION_ATTEMPTED` -> `ACL_MUTATED` -> `VALIDATOR_VERIFIED` -> `AUDIT_COMMITTED` (plus `MUTATION_UNCERTAIN`).
  - Validates `AuditOutputPath` before mutation (rejects existing files, directories, paths inside target, reparse points/ancestors, and unwritable destinations; uses `FileMode.CreateNew`).
  - Persists pre-mutation Owner, SDDL, ACL rules, and iterative child data inventory SHA-256 to disk before `Set-Acl` (never memory-only).
  - Preserves true `aclMutated` / `migrated` / `mutationUncertain` / `operatorReconciliationRequired` state on post-`Set-Acl` failures without blind ACL rollback, and accurately documents NTFS inheritance propagation on unprotected children vs protected children.

## 3. T01 Consolidated Local Regression Results

- **Root `npm run build` (`verify:ultra`) & `npm pack --dry-run`**: PASS (exit `0`, `evidence/raw-logs/r06-r2-root-build-and-pack-2026-12-14.log`)
- **`vnext` `npm run build` (`tsc`) & Tracked Dist Parity**: PASS (`DIST_PARITY_EXIT=0`, `git diff --exit-code -- vnext/dist` = `0`)
- **PowerShell AST Validation (`vnext/scripts/windows/*.ps1`)**: 14/14 PASS, 0 parse errors (`evidence/raw-logs/r06-r2-arm64-and-ps-parity-2026-12-14.json`)
- **`npx ts-node tests/run-r06-windows-tests.ts`**: PASS (23 passed, 0 failed, exit `0`, `evidence/raw-logs/r06-r2-windows-tests-2026-12-14.log`)
- **`npx ts-node tests/run-issue29-windows-tests.ts`**: PASS (57 passed, 0 failed, exit `0`, `evidence/raw-logs/r06-r2-issue29-windows-tests-2026-12-14.log`)
- **`npx ts-node tests/run-issue31-windows-tests.ts`**: PASS (33 passed, 0 failed, exit `0`, `evidence/raw-logs/r06-r2-issue31-windows-tests-2026-12-14.log`)
- **Single Full `npx ts-node tests/run-all-tests.ts`**: PASS — **53/53 suites executed, 812 passed, 0 failed, exit `0`** (`evidence/raw-logs/r06-r2-run-all-tests-2026-12-14.log`)

## 4. Legacy Upgrade & Rollback Compatibility

- **Upgrade from `139c5b9` / `469ae027`**: Pre-existing inherited `devspace-ultra-backups` is caught by `preflight-service-dirs.js` before replacing `DevSpaceUltra_LocalAgent`; operator runs `migrate-private-dir-acl.ps1 -LiteralPath ... -ConfirmMigrate -AuditOutputPath ...`. `.monitor-health.json` remains `version: 1` backwards-compatible, and legacy `classifyHealth` behavior without `requireAttemptCorrelation` is preserved.
- **Rollback to `139c5b9`**: No new per-device control filenames were added to `controlDir` (preventing `UNKNOWN_RESIDUAL_ARTIFACT` in `139c5b9` `scanResidualArtifacts`). Clean `stop-agent.ps1` + switching `releaseDir` to `139c5b9` remains 100% compatible with the hardened Protected DACL on `devspace-ultra-backups`.

## 5. Pending Production Acceptance (Out of Scope / Guardrailed)

1. Production `DevSpaceUltra_HealthMonitor` registration (`register-health-monitor-task.ps1 -ConfirmInstall`) and live verification (`verify-health-monitor.ps1 -RequireExecuted -RequireHealthy -Json`) after review approval and production release promotion.
2. **R05-A / R05-B** physical Windows Restart & Shutdown / Cold Boot acceptance on `Workstation-1` (pending explicit operator interruption approval).
