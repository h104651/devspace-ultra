# R06 Candidate R3 — Final Limited Closure Report (`2026-12-14`)

- **Repository**: `h104651/devspace-ultra`
- **Target Branch**: `fix/vnext-recovery-deployment-preflight`
- **Base Candidate (R2)**: `3939cc5cd5c902d08b034f210d3f1cfa7360e929`
- **Prior Candidate (R1)**: `1bac860c1a1e498f20903061504e35f414992818`
- **Original PR #28 HEAD (Unmodified)**: `469ae027747362e9c6d91467e12dc6008b981df5`
- **Main (Unmodified)**: `69478da115b81d13d0deecbbba39eacf48bdcbe5`
- **Production Release (Unmodified)**: `139c5b90b319e9a3e048fd2c83e7b217375717e9`
- **Host**: `Workstation-1` (`win32/arm64`, Node `v22.24.0`, PE `0xaa64`)

---

## 1. R3-01 — B03 Remaining Attempt Anchor Closure

- **Files Changed**:
  - `vnext/scripts/windows/monitor-agent-health.js`
  - `vnext/scripts/windows/ipc-control.js`
  - `vnext/tests/integration/r06-recovery-deployment-preflight.test.ts`
  - `vnext/tests/unit/windows-service-standardization.test.ts`
- **Fixes**:
  1. `monitor-agent-health.js`: In `validateRecoveryDiagnostic()` with `requireAttemptCorrelation: true`, `FAIL_CLOSED` and `RECOVERY_PENDING_GATEWAY` diagnostics now strictly require a verified `expectedAttemptInstanceId` (Attempt Anchor) and no longer accept another attempt solely via matching `previousInstanceId` when `expectedAttemptInstanceId` is absent.
  2. `monitor-agent-health.js` & `ipc-control.js`: `recoveryContext.bootEpochFingerprint` and `recoveryContext.startedAt` now actively participate in diagnostic correlation validation (requiring valid 64-hex boot match against `recDiag.bootEpochFingerprint` and current boot, plus finite non-future `startedAt` with `diagMs >= startedAt`).
  3. **Real Case 3 Backup Root ACL Failure Path**: Because Case 3 `assertSafeBackupRoot()` fails before `recovery-journal.json` is created and `abortStartup()` releases `recovery.lock`, no trusted Attempt Anchor exists on disk for automated monitoring. `recovery-diagnostic.json` still preserves the raw `IPC_ACL_INVALID_BACKUP_DIR` diagnostic for operator forensics, while `monitor-agent-health.js` safely degrades to generic `PENDING` (`IPC_OWNER_NOT_LIVE`) and escalates to `ALERT` after `ALERT_AFTER_MS` (`300_000` ms), avoiding false exact alerts from unrelated attempts.
  4. **Rollback & Authorization Preservation**: Zero new per-device control filenames added to `controlDir` (preserving `139c5b9` `scanResidualArtifacts` compatibility) and zero changes to recovery authorization conditions.
- **Added Limited Regressions (A–E)**:
  - `R06-03` updated to verify degraded `PENDING` (`IPC_OWNER_NOT_LIVE`) + preserved `recovery-diagnostic.json` on real Case 3 ACL failure without journal and with released `recovery.lock`.
  - `R06-R3-B03` (plus unit assertions in `windows-service-standardization.test.ts`) verifies: (A) real Case 3 ACL failure + `ALERT_AFTER_MS` escalation; (B) same boot + same previous owner + different attempt (both unanchored and anchored via `recovery.lock`); (C) `recoveryContext` boot mismatch & `startedAt` time baseline mismatch; (D) trusted attempt via both `recovery.lock` and `recovery-journal.json`; (E) corrupt/untrusted/absent anchor never emits false exact alert.

---

## 2. R3-02 — B04 Immutable Pre-Mutation Audit

- **File Changed**: `vnext/scripts/windows/migrate-private-dir-acl.ps1`
- **Fixes**:
  1. **Immutable Separate Audit Files**: Replaced `WriteAllText` overwrite on `$preAuditPath` with separate files derived from `$AuditOutputPath` (or an isolated private protected temp directory when omitted):
     - Pre-Mutation Audit: `<stem>.pre-mutation<ext>` (persisted before `Set-Acl`, never opened for write or modified afterward).
     - Final Audit: `<baseOutputPath>` (written only on success).
     - Error Audit: `<stem>.error<ext>` (written only on failure after pre-mutation audit exists).
  2. **Crash-Safe Non-Overwriting Atomic Commit**: `Write-ImmutableAuditFile` writes to a unique staging file (`.tmp-audit-*.json`) in the verified audit directory, flushes with `Flush($true)`, applies a private protected `FileSecurity` DACL, atomically moves via `[IO.File]::Move($stagePath, $targetPath)` (which refuses to overwrite existing targets), and cleans up incomplete staging files on failure.
  3. **Audit Destination & File Trust Validation**: Pre-checks and commit-time checks verify zero reparse points on ancestors/dir/targets, refuse any pre-existing final/pre-mutation/error sibling file, verify trusted owner and absence of untrusted write/replacement ACEs or blocking Deny ACEs on `$auditDir` and its parent, and verify owner/DACL on committed audit files without `takeown`, `SetOwner`, or recursive ACL mutation.
  4. **Truthful State & No Blind Rollback**: Preserves `aclMutated`, `migrated`, `mutationUncertain`, `validatorVerified`, `auditCommitted`, `operatorReconciliationRequired`, `preMutationAuditPath`, and `preMutationAuditSha256` across all failure paths; Final/Error write failures never corrupt Pre-Mutation Audit or blindly roll back hardened ACLs.
- **Added Limited Regressions (A–E)**:
  - Updated `R06-B04` in `vnext/tests/integration/r06-recovery-deployment-preflight.test.ts` to cover: pre-existing sibling refusal, untrusted audit directory ACL rejection, reparse point rejection, (A) partial Final Audit write failure mid-stream, (B) Final Audit create/commit failure without overwriting existing target, (C) Error Audit write failure, (D) byte-for-byte `Buffer.compare` and SHA-256 invariance of Pre-Mutation Audit across all failures, and (E) clean migration + idempotency + child data SHA-256 preservation.

---

## 3. R3-03 — Workstation-1 Read-Only Offline Diagnosis (Independent)

- **Evidence File**: `evidence/raw-logs/r06-r3-ws1-offline-diagnosis-2026-12-14.json`
- **Target**: `Workstation-1` (`TESTPC`), Device ID `win11-arm64-workstation`, Production Release `139c5b9`.
- **Findings (Strictly Read-Only)**:
  1. **Not Reboot / Sleep / Network Outage / ACL Failure**: System last booted `2026-12-14T00:43:16.3298880Z` (`08:43:16` Taiwan time) with zero subsequent sleep/reboot/shutdown events in the System log.
  2. **Backup Root ACL Intact**: `C:\Users\testuser\AppData\Local\devspace-ultra-backups` remains `AreAccessRulesProtected = True` (`D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;S-1-5-21-3495889587-2993447374-3618865335-1000)`).
  3. **No Fail-Closed / No Active Processes**: Zero active DevSpace agent/daemon/worker/wscript processes; `lockDir` empty; `controlDir` has no `.control.json`, `.daemon.lock`, `.recovery.lock`, or `.recovery-journal.json`.
  4. **Actual Root Cause (`05:09:56`–`05:10:21Z` / `13:09:56`–`13:10:21` TST)**:
     - `05:09:56Z`: `MsiInstaller` (Event `1040`, PID `23116`) began upgrading Node.js via WinGet (`node-v22.24.0-arm64.msi`).
     - `05:09:58Z`: `Microsoft-Windows-RestartManager` (Event `10000`, `10005`, `10010`) logged `Application 'C:\Program Files\nodejs\node.exe' (pid 18472) cannot be restarted - Application SID does not match Conductor SID` (and likewise for worker PID `5600`).
     - `05:09:58.940Z`: Production daemon PID `18472` received `SIGHUP`, drained worker PID `5600` cleanly (`exitCode=0`, `CLEAN_STOP`), released locks/mailboxes, and wrote `.health.json` (`phase=STOPPED`, `reason=OPERATOR_STOP`, `cleanShutdown.trigger=SIGNAL_STOP`, `verified=true`, `lockReleased=true`, `mailboxCleaned=true`) at `05:10:00.797Z`.
     - `05:10:20Z`: Node.js `22.24.0` MSI installation succeeded (Event `1033` / `11707`), leaving `DevSpaceUltra_LocalAgent` (`State=Ready`, `LastRunTime=2026-12-14T02:48:14Z`, `LastTaskResult=0`) unstarted because RestartManager could not auto-restart it.
     - Prior `00:43:49Z` `IPC_ACL_INVALID_BACKUP_DIR` failure was already cleanly recovered at `02:48:24Z` (`.recovery-diagnostic.json` `COMMITTED`).
  5. **Action Taken**: Preserved production state strictly untouched (no reboot, no code change, no candidate deployment, no ownership deletion). Since `139c5b9` stopped cleanly (`CONTROL_NOT_FOUND` + `OPERATOR_STOP`) and Backup Root ACL is protected, the operator may start `139c5b9` via its existing `start-agent.ps1` / `DevSpaceUltra_LocalAgent` task whenever ready.

---

## 4. R3-04 — Consolidated Acceptance Results

- **Root `npm run build` (`verify:ultra`) & `npm pack --dry-run`**: PASS (exit `0`, `evidence/raw-logs/r06-r3-root-build-and-pack-2026-12-14.log`)
- **`vnext` `npm run build` (`tsc`) & Tracked Dist Parity**: PASS (`distParityExitCode = 0`, `git diff --exit-code -- vnext/dist` = `0`)
- **PowerShell AST Validation (`vnext/scripts/windows/*.ps1`)**: 14/14 PASS, 0 parse errors (`evidence/raw-logs/r06-r3-arm64-and-ps-parity-2026-12-14.json`)
- **`npx ts-node tests/run-r06-windows-tests.ts`**: PASS (24 passed, 0 failed, exit `0`, `evidence/raw-logs/r06-r3-windows-tests-2026-12-14.log`)
- **`npx ts-node tests/run-issue29-windows-tests.ts`**: PASS (57 passed, 0 failed, exit `0`, `evidence/raw-logs/r06-r3-issue29-windows-tests-2026-12-14.log`)
- **`npx ts-node tests/run-issue31-windows-tests.ts`**: PASS (34 passed, 0 failed, exit `0`, `evidence/raw-logs/r06-r3-issue31-windows-tests-2026-12-14.log`)
- **Single Full `npx ts-node tests/run-all-tests.ts`**: PASS — **53/53 suites executed, 813 passed, 0 failed, exit `0`** (`evidence/raw-logs/r06-r3-run-all-tests-2026-12-14.log`)
