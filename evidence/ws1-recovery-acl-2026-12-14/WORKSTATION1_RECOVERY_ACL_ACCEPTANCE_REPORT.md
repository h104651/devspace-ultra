# Workstation-1 — Production Recovery ACL Repair & Reboot Acceptance Report (2026-12-14)

- **Repository**: `h104651/devspace-ultra`
- **Workstation / Host**: `Workstation-1` (`TESTPC`, `win32/arm64`, Node `v22.23.2`)
- **Device ID**: `win11-arm64-workstation`
- **Production Release SHA**: `139c5b90b319e9a3e048fd2c83e7b217375717e9`
- **Production Agent Path**: `C:\Users\testuser\AppData\Local\devspace-ultra-139c5b9\vnext`
- **Scheduled Task**: `DevSpaceUltra_LocalAgent`
- **Cloudflare Production Version**: `5818b4d4-0df6-420a-83e7-7013b8137eb3`
- **PR #28 Candidate HEAD (Audited Read-Only, Not Deployed)**: `469ae027747362e9c6d91467e12dc6008b981df5` (Root CI 9/9 PASS, vNext CI 6/6 PASS)
- **Report Date**: `2026-12-14` (UTC+08:00)

---

## 1. Safety Guardrails & Scope Compliance

- Did **not** modify `main`, merge PR #28, deploy Cloudflare Worker, upgrade Production Agent (`139c5b9`), or trigger CI.
- Did **not** modify Workstation-2 (`win11-arm64-node2`).
- Did **not** expand `projects.json` permissions, enable `ALLOW_RAW_SHELL`, add OAuth scopes, or issue/rotate tokens.
- Did **not** delete or alter any existing `pre-*`, `prod-*`, `post-reboot-audit-*`, residual ownership locks, or recovery evidence.
- Did **not** reboot or shut down Windows without explicit user interruption approval (`R05-A` and `R05-B` remain **PENDING**).
- All logs, XML, and JSON evidence are sanitized (no tokens, `ipcSecret`, `recoveryNonce`, `recoveryTicket`, or full `.env`).

---

## 2. Acceptance Matrix

| ID | Verification Item | Status | Observed Evidence / Notes |
|---|---|---|---|
| **R01** | Pre-repair evidence, identity, ancestor & security audit | **PASS** | `DevSpaceUltra_LocalAgent` -> `139c5b9`, `AGENT_ID=win11-arm64-workstation`, 0 conflicting processes, 0 reparse points, 29 backup files hashed |
| **R02** | Limited Backup Root ACL repair & official validator | **PASS** | Only `C:\Users\testuser\AppData\Local\devspace-ultra-backups` updated (`AreAccessRulesProtected=True`, Owner=`TESTPC\testuser`); `ipc-private-acl.ps1` exit `0`; 29/29 files SHA-256 unchanged |
| **R03** | Official cross-boot recovery via `DevSpaceUltra_LocalAgent` | **PASS** | Case 3 recovery authorized (`recoveryEpoch=2`), `reboot-recovery-2026-12-14T02-48-17-477Z-21142b64` created, 4 residuals archived, journal `COMMITTED`, session `bac10017-ecf2-48df-a3ef-c41a026367ea` |
| **R04-a** | Daemon/Worker single-instance, registration & Gateway `HEARTBEAT_ACK` | **PASS** | Daemon PID `18472`, Worker PID `5600`, single TCP `:443` `192.168.183.212:53864 -> 104.21.73.12:443`, `monitorPhase=HEALTHY` |
| **R04-b** | Continuous 10+ minute stability window | **PASS** | 11/11 samples (`02:49:17Z`–`02:59:38Z`, `uptimeMs=680349`), `HEARTBEAT_ACK` (`ageMs` 1085–9331 ms), `consecutiveRapidExits=0`, 0 restarts/fences |
| **R04-c** | Local `TaskExecutor` non-destructive smoke & negative boundary checks | **PASS** | 5 read-only capabilities passed on live `projects.json`; `local:raw_shell` -> `RAW_SHELL_DENIED`; path escape -> `LOCAL_PROJECT_PATH_ESCAPE`; Gateway `/health` 200 & `/mcp` unauth 401 |
| **R04-d** | End-to-end remote ChatGPT MCP client verification (`device_status`, etc.) | **PENDING** | No ChatGPT OAuth user token minted/used locally; handed off with live session evidence for ChatGPT independent verification |
| **R05-A** | Real Windows Restart acceptance | **PENDING** | Requires explicit user permission to interrupt local work and restart Windows |
| **R05-B** | Real Windows Shutdown / Cold Boot acceptance | **PENDING** | Requires explicit user permission to shut down and power on Windows |
| **R06** | Read-only deployment root-cause audit, isolated repro & minimal fix plan | **PASS** | Root cause + observability gap reproduced in isolated fixture (`IPC_ACL_INVALID_BACKUP_DIR` + `IPC_OWNER_NOT_LIVE` -> `STATUS_UNVERIFIED`); PR #28 confirmed affected |
| **R07** | Sanitized acceptance report, SHA-256 manifest & GitHub evidence branch | **PASS** | Committed on `evidence/ws1-recovery-acl-2026-12-14` without modifying `main`, PR #28, or triggering CI |

---

## 3. Incident Timeline & Root Cause Analysis

### 3.1 Timeline (UTC / UTC+08:00)

| Time (UTC) | Time (UTC+08:00) | Event |
|---|---|---|
| `2026-11-25 08:07:55` | `2026-11-25 16:07:55` | Initial migration created `C:\Users\testuser\AppData\Local\devspace-ultra-backups` with standard inherited ACL (`AreAccessRulesProtected=False`, Owner `BUILTIN\Administrators`), while creating protected subdirs (`pre-55a8e39-20261125`, `prod-55a8e39-20261125`). |
| `2026-12-07 07:55:41` | `2026-12-07 15:55:41` | Production upgraded to `139c5b90b319e9a3e048fd2c83e7b217375717e9`. Operator manually moved legacy residuals into `pre-139c5b9-20261207` (protected) without checking parent `devspace-ultra-backups`. Agent started via Case 1 (Clean Normal Startup) and never invoked `createBackupDirectories()`. |
| `2026-12-11 09:38:55` | `2026-12-11 17:38:55` | Windows OS shutdown triggered `OS_WM_ENDSESSION`; worker PID `17732` drained cleanly (`CLEAN_STOP`), while Windows completed shutdown before residual `daemon.lock` / `control.json` unlink finished. |
| `2026-12-14 00:43:16` | `2026-12-14 08:43:16` | Windows boot (`kernelBootRecordId=205962`, `prefetchBootId=62`). |
| `2026-12-14 00:43:44` | `2026-12-14 08:43:44` | `DevSpaceUltra_LocalAgent` triggered on logon (`PT10S` delay). Case 3 Cross-Boot Recovery passed Gateway preflight, called `createBackupDirectories()`, and failed ACL validation on `C:\Users\testuser\AppData\Local\devspace-ultra-backups` (`AreAccessRulesProtected=False`). |
| `2026-12-14 00:43:49` | `2026-12-14 08:43:49` | Daemon logged `[DAEMON][FAIL_CLOSED] IPC_ACL_INVALID_BACKUP_DIR. Operator audit required.`, wrote `9d966232...recovery-diagnostic.json`, and exited with code `0` (so Task Scheduler reported `LastTaskResult=0`). |
| `2026-12-14 02:47:xx` | `2026-12-14 10:47:xx` | R01 audit + R02 protected DACL applied strictly to `C:\Users\testuser\AppData\Local\devspace-ultra-backups`; `ipc-private-acl.ps1` exited `0`; 29/29 backup files SHA-256 unchanged. |
| `2026-12-14 02:48:14` | `2026-12-14 10:48:14` | R03 triggered `DevSpaceUltra_LocalAgent`. Case 3 recovery authorized (`epoch=2`), archived 4 residuals to `reboot-recovery-2026-12-14T02-48-17-477Z-21142b64`, started Daemon `18472` + Worker `5600`, committed journal `782f0fc0f839e8de9db03410bea6e66a` for session `bac10017-ecf2-48df-a3ef-c41a026367ea`. |
| `2026-12-14 02:49:17`–`02:59:38` | `2026-12-14 10:49:17`–`10:59:38` | R04 10+ minute stability sampling: 11/11 `HEARTBEAT_ACK` + `HEALTHY` (`uptimeMs=680349`). |

### 3.2 Root Cause Analysis

1. **Pre-existing Unprotected Backup Root**: `recovery-transaction.js` defaults `defaultBackupRoot()` on Windows to `%LOCALAPPDATA%\devspace-ultra-backups` (`C:\Users\testuser\AppData\Local\devspace-ultra-backups`), the exact same folder created during earlier deployment backups on `2026-11-25` with standard inherited permissions (`AreAccessRulesProtected=False`).
2. **Create-Only ACL Enforcement**: `ipc-private-acl.ps1 -Create` only applies `SetAccessRuleProtection($true, $false)` when creating a **non-existent** directory. Because `devspace-ultra-backups` already existed, Case 3 `createBackupDirectories()` skipped creation and failed closed on `!$acl.AreAccessRulesProtected`.
3. **Late Detection Path**: Neither deployment (`register-agent-task.ps1`) nor normal startup (`agent-daemon.js` Case 1) preflights `defaultBackupRoot()`, so the defect stayed latent since `2026-12-07` until the first reboot with residual `daemon.lock` (`2026-12-14`).

---

## 4. R01 / R02 ACL Verification & Diff

- **Running Principal**: `TESTPC\testuser` (`S-1-5-21-3495889587-2993447374-3618865335-1000`)
- **Ancestor Chain (`C:\` -> `AppData\Local` -> `devspace-ultra-backups`)**: `IsReparsePoint=False` at every segment; parent `C:\Users\testuser\AppData\Local` owned by `BUILTIN\Administrators` (`S-1-5-32-544`), no untrusted replacement rights (`DeleteSubdirectoriesAndFiles`, `ChangePermissions`, `TakeOwnership`).
- **Backup Root ACL Diff (`C:\Users\testuser\AppData\Local\devspace-ultra-backups`)**:
  - **Before**:
    - `Owner`: `BUILTIN\Administrators` (`S-1-5-32-544`)
    - `AreAccessRulesProtected`: `False`
    - `SDDL`: `O:BAG:S-1-5-21-3495889587-2993447374-3618865335-513D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;S-1-5-21-3495889587-2993447374-3618865335-1000)` (all inherited)
  - **After**:
    - `Owner`: `TESTPC\testuser` (`S-1-5-21-3495889587-2993447374-3618865335-1000`)
    - `AreAccessRulesProtected`: `True`
    - `SDDL`: `O:S-1-5-21-3495889587-2993447374-3618865335-1000G:S-1-5-21-3495889587-2993447374-3618865335-513D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;S-1-5-21-3495889587-2993447374-3618865335-1000)` (explicit `FullControl` only for `SYSTEM`, `Administrators`, `TESTPC\testuser`; zero Deny ACEs)
- **Official Validator (`Windows PowerShell 5.1` -> `vnext/scripts/windows/ipc-private-acl.ps1 -LiteralPath ... -Kind Directory`)**: **Exit Code `0`**.
- **Existing Backup Data Integrity**: All 29 pre-existing files across `pre-55a8e39-20261125`, `prod-55a8e39-20261125`, `pre-983bce1-20261126`, `pre-df8152f-20261203`, `post-reboot-audit-20261204-1453`, and `pre-139c5b9-20261207` verified via SHA-256 before R02, after R02, and after R03 (**0 mismatches**).

---

## 5. R03 / R04 Recovery, Online Stability & Smoke Tests

### 5.1 Cross-Boot Recovery Transaction (R03)

- Triggered `DevSpaceUltra_LocalAgent` at `2026-12-14T02:48:13.88Z` (`10:48:13` +08:00).
- Boot Identity verified: `kernelBootRecordId=205962`, `kernelStartTimeUtc=2026-12-14T00:43:16.3298886Z`, `prefetchBootId=62`, `bootEpochFingerprint=d33117bf7866775d4421dfce04cccc498e9fb793a7314680fed097a93e06001c`.
- Prior Boot Identity verified against EventLog anchor: `kernelBootRecordId=205352`, `bootEpochFingerprint=c20c3992ab3301662d07c5613b362d48c470c67a2f3fef2a0f4bf3750606205e`.
- Gateway Recovery Preflight admitted (`recoveryEpoch=2`, `journalId=782f0fc0f839e8de9db03410bea6e66a`).
- Protected backup created: `C:\Users\testuser\AppData\Local\devspace-ultra-backups\reboot-recovery-2026-12-14T02-48-17-477Z-21142b64`; 4 residuals archived (`daemon.lock`, `control.json`, `health.json`, `.21142b64dc7545239030f265bdd5add3.ipc`).
- Process chain:
  - `node.exe` (`PID 18472`) -> `agent-daemon.js`
  - `node.exe` (`PID 5600`) -> `dist\cli\agent-cli.js --supervised-recovery-delay-ms 0 --recovery-mode`
  - `shutdown-watcher-arm64.exe --lifecycle-guard` (`PID 2552`)
  - `shutdown-watcher-arm64.exe` (`PID 15948`, `hwnd=2950842`)
- Journal state: `COMMITTED` at `2026-12-14T02:48:24.125Z` for Gateway session `bac10017-ecf2-48df-a3ef-c41a026367ea`.

### 5.2 10-Minute Stability & Unchanged Security Posture (R04)

- **10+ Minute Heartbeat Window**: 11 samples (`02:49:17Z` to `02:59:38Z`), `uptimeMs` progressed from `59246` to `680349` (11.3 minutes), `daemonPid=18472`, `agentPid=5600`, `consecutiveRapidExits=0`, `recoveryPendingCommit=false`, `gatewayState=HEARTBEAT_ACK` (`ageMs` 1085–9331 ms), `monitorPhase=HEALTHY`.
- **Single Outbound TCP Socket**: `192.168.183.212:53864 -> 104.21.73.12:443` (`Established`, owning PID `5600`).
- **Unchanged Security Posture**:
  - `.env` (`2026-11-25T08:08:19Z`) and `projects.json` (`2026-09-24T07:18:50Z`, 6 projects) unmodified.
  - `ALLOW_RAW_SHELL=false` -> `EnvironmentProbe` excludes `local:raw_shell`; `TaskExecutor` rejects `local:raw_shell` with `RAW_SHELL_DENIED` and path escape with `LOCAL_PROJECT_PATH_ESCAPE`.
  - Note on `hostExecutionBlocked: true`: On deployed production release `139c5b9`, raw host shell execution is blocked via `ALLOW_RAW_SHELL=false` (`RAW_SHELL_DENIED`); the explicit `hostExecutionBlocked: true` client flag exists in PR #28 (`469ae027`, `vnext/src/cli/agent-cli.ts`), which remains unmerged and undeployed.
  - Gateway `/.well-known/oauth-protected-resource/mcp` `scopes_supported` unchanged (`offline_access`, `mcp:access`, `tasks:submit`, `tasks:read`, `artifacts:read`, `kaggle:submit`, `kaggle:read`, `local:read`, `local:write`, `local:test`, `swarm:dispatch`).
- **Non-Destructive Smoke Checks**:
  - Gateway `/health` -> `200 {"ok":true}`; `/.well-known/oauth-authorization-server` -> `200`; `POST /mcp` unauthenticated -> `401` with `WWW-Authenticate` Bearer resource metadata challenge.
  - Local `TaskExecutor` on live `projects.json`: `local:list_projects` (`6`), `local:project_status` (`devspace-ultra`, `gitDetected=true`), `local:git_status` (`feature/vnext-remote-gateway`), `local:list_directory` (`vnext/scripts`), `local:read_file` (`vnext/package.json`).

---

## 6. R06 — Deployment Process Root-Cause Audit & Permanent Fix Proposal

### 6.1 14-Point Audit Findings

1. **`139c5b9` install/upgrade procedure**: `install.ps1` only installs global CLI npm package; `WINDOWS_SERVICE_SOP.md` relies on manual steps and lacks automated backup-root ACL preflight.
2. **How `pre-*` / `post-reboot-audit-*` were created**: Created under `C:\Users\testuser\AppData\Local\devspace-ultra-backups` starting `2026-11-25`; child dirs used protected ACLs (`pre-55a8e39`, `pre-139c5b9`, etc., except `pre-df8152f`), while the parent root kept inherited ACL from `AppData\Local`.
3. **Backup Root origin**: Created during `2026-11-25` pre-migration backup prior to Issue #31 recovery code.
4. **Backup Root initialization/preflight**: Absent in `register-agent-task.ps1`, `service-common.ps1`, `start-agent.ps1`, and `agent-daemon.js` Case 1 (`skipInitialDirPrecheck: true` only checks `controlDir` and `lockDir` in `agent-daemon.js:203-208`).
5. **Recovery Case 3**: Checks/creates `backupRoot` only at `recovery-transaction.js:1366` **after** `waitForGatewayPreflight` already succeeded.
6. **`ipc-private-acl.ps1 -Create`**: Only sets protected DACL when `!Exists($full)`; never initializes or migrates an existing directory.
7. **`DEVSPACE_AGENT_BACKUP_DIR`**: Unset in `.env`, defaulting to `%LOCALAPPDATA%\devspace-ultra-backups` (`recovery-transaction.js:77-78`), colliding with deployment backup folders.
8. **Legacy scripts**: Repo root `Enable-AutoStart.bat`, `scripts\register-agent-task.ps1`, `scripts\agent-daemon.js`, `scripts\check-status.ps1` contain hardcoded legacy Desktop/src paths (`C:\Users\testuser\Desktop\devspace-ultra`), superseded by `vnext/scripts/windows/` using `service-config.js`.
9. **Scheduled Task alignment**: Production `DevSpaceUltra_LocalAgent` matches `139c5b9\vnext\scripts\windows\register-agent-task.ps1`.
10. **PR #28 (`469ae027`) impact**: PR #28 did **not** modify `recovery-transaction.js`, `ipc-private-acl.ps1`, `register-agent-task.ps1`, `agent-daemon.js`, `ipc-control.js`, or `monitor-agent-health.js`, so **PR #28 inherits the exact same deployment/preflight/observability gap**.
11. **Issue #31 regression test gap**: `vnext/tests/integration/issue31-local-recovery-and-shutdown.test.ts` (`createIsolatedDirs`) unconditionally calls `assertPrivateDirectory(backupDir, true)` on a fresh directory, so no test covered a **pre-existing** `backupRoot` with inherited ACL.
12. **Deploy preflight**: Does not validate all recovery directories (`controlDir`, `lockDir`, `backupRoot`) before switching Scheduled Task.
13. **Exit 0 fail-closed observability**: `agent-daemon.js` exits `0` on fail-closed to prevent Task Scheduler retry loops, causing `LastTaskResult=0` on startup failure.
14. **Health Monitor blindspot (New Finding & Isolated Repro)**: `DevSpaceUltra_HealthMonitor` was not registered on Workstation-1; additionally, in `ipc-control.js:48-94`, `recoveryDiagnostic` is only loaded when `!fs.existsSync(controlPath)`. During Case 3 failure, prior `control.json` still exists, so `ipc-control.js status` returns `IPC_OWNER_NOT_LIVE: operator reconciliation required.` without `recoveryDiagnostic`, and `monitor-agent-health.js:34-54` classifies it as `PENDING / STATUS_UNVERIFIED` (for 5 minutes, then `ALERT / STATUS_UNVERIFIED`) instead of immediate `ALERT / IPC_ACL_INVALID_BACKUP_DIR`.
    - Verified in isolated reproduction (`ws1-r06-isolated-repro-2026-12-14.json`).

### 6.2 Minimal Permanent Fix Proposal (For ChatGPT Review — Not Applied)

1. **Startup & Deploy Preflight (`register-agent-task.ps1` / `service-common.ps1` / `agent-daemon.js`)**:
   - Export a shared `resolveBackupRoot(controlDir)` helper in `recovery-transaction.js` and validate `backupRoot` alongside `controlDir`/`lockDir` in `agent-daemon.js` startup AND in a read-only `preflight-service-dirs` check invoked by `register-agent-task.ps1` before switching the Scheduled Task.
   - On clean install where `backupRoot` does not exist, create it via `assertPrivateDirectory(backupRoot, true)` (protected DACL from day 1).
   - If `backupRoot` already exists and fails `assertPrivateDirectory(backupRoot, false)`, **fail closed** with actionable diagnostics (`IPC_ACL_INVALID_BACKUP_DIR`) — never silently rewrite unknown ACLs or take unknown ownership at runtime.
2. **Explicit Auditable Migration Script (`migrate-private-dir-acl.ps1` / explicit `-MigrateExistingBackupRoot` operator step)**:
   - Require explicit operator invocation; verify no reparse points, verify parent ACL, verify current owner is already in `$trusted` (`currentUserSid`, `SYSTEM`, `Administrators`) and zero untrusted Allow ACEs / user Deny ACEs exist before converting inherited DACL to protected explicit DACL (`SetAccessRuleProtection($true, $false)`), preserving all child backup data and recording a before/after audit JSON. If any untrusted owner/ACE/reparse point exists, abort without changing ACLs.
3. **Health Monitor & `ipc-control.js` Observability Fix**:
   - In `ipc-control.js`, when `control.json` exists and `process.kill(control.daemonPid, 0)` fails (`IPC_OWNER_NOT_LIVE`), also attach verified `lastKnownHealth` and `recoveryDiagnostic` (read-only).
   - In `monitor-agent-health.js`, check `status?.recoveryDiagnostic?.state === 'FAIL_CLOSED'` even when `error === 'IPC_OWNER_NOT_LIVE: operator reconciliation required.'` so fail-closed cross-boot recovery triggers an immediate `ALERT` with the exact diagnostic reason.

### 6.3 Proposed 12-Case Regression Test Matrix

1. Backup Root does not exist -> created with protected DACL on install/startup.
2. Backup Root exists and is already protected/valid -> passes preflight and Case 3 recovery.
3. Backup Root exists with inherited ACL (`AreAccessRulesProtected=False`) -> fails closed with `IPC_ACL_INVALID_BACKUP_DIR` during preflight & Case 3; explicit migration succeeds only when owner/ACEs are strictly trusted.
4. Backup Root contains untrusted ACE -> fails closed; migration refuses to auto-fix.
5. Backup Root has untrusted Owner -> fails closed; migration refuses `takeown`.
6. Backup Root or ancestor has Reparse Point / Junction -> fails closed.
7. Backup Root contains existing `pre-*` backup files -> SHA-256 preserved byte-for-byte after migration & Case 3 recovery.
8. Parent directory (`AppData\Local` fixture) has untrusted replacement permissions -> fails closed.
9. Cross-boot Recovery Case 3 end-to-end with pre-existing validated Backup Root -> `COMMITTED`.
10. Install / upgrade preflight (`register-agent-task.ps1` / preflight helper) -> detects invalid Backup Root before switching Scheduled Task.
11. Fail-Closed observability (`ipc-control.js status` + `monitor-agent-health.js`) -> `IPC_OWNER_NOT_LIVE` + `recoveryDiagnostic.state=FAIL_CLOSED` yields immediate `ALERT` with `reason=IPC_ACL_INVALID_BACKUP_DIR`.
12. Post-fix Windows Restart & Cold Boot hardware acceptance (manual physical gate).

---

## 7. Unfinished Items & Next Actions

1. **Pending User Reboot Approval (`R05-A` Windows Restart & `R05-B` Shutdown / Cold Boot)**:
   - Both real reboot acceptance tests are **PENDING** until the user confirms it is safe to interrupt local work and restart/shut down Workstation-1.
2. **Pending Independent ChatGPT MCP Verification (`R04-d`)**:
   - Live Gateway session `bac10017-ecf2-48df-a3ef-c41a026367ea` is active for `win11-arm64-workstation`; ChatGPT can independently run `device_status`, `local_project_list`, `local_project_status`, `local_git_status`, `local_read_file`, and `local_list_directory`.
3. **Pending ChatGPT Review of R06 Minimal Fix**:
   - No code changes were made to `main`, PR #28, or production `139c5b9`.
