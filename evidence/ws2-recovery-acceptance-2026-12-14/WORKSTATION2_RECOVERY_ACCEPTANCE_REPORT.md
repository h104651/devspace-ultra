# Workstation-2 — Production Recovery & Independent R06 Acceptance Report (2026-12-14)

- **Repository**: `h104651/devspace-ultra`
- **Workstation / Host**: `Workstation-2` (`TESTPC`, `win32/arm64`, OS `Microsoft Windows NT 10.0.28000.0`, Node `v24.18.0`, PowerShell `5.1.28000.2804`)
- **Device ID**: `win11-arm64-node2`
- **Running User / SID**: `testpc\testuser` (`S-1-5-21-2698635606-195122065-1297062025-1000`)
- **Production Release SHA**: `139c5b90b319e9a3e048fd2c83e7b217375717e9`
- **Production Agent Path**: `C:\Users\testuser\AppData\Local\devspace-ultra-139c5b9\vnext`
- **Scheduled Task**: `DevSpaceUltra_LocalAgent`
- **PR #28 HEAD (Untouched)**: `469ae027747362e9c6d91467e12dc6008b981df5`
- **Main (Untouched)**: `69478da115b81d13d0deecbbba39eacf48bdcbe5`
- **R06 Candidate R3 Verified (Detached HEAD, Untouched)**: `b7f676ce26374dfba64e978650f26926fa7b2d70` (`fix/vnext-recovery-deployment-preflight`) — see [`W2-06_FINAL_R3_ACCEPTANCE_REPORT.md`](W2-06_FINAL_R3_ACCEPTANCE_REPORT.md)
- **R06 Baseline Reviewed (R2, Untouched)**: `3939cc5cd5c902d08b034f210d3f1cfa7360e929` (`fix/vnext-recovery-deployment-preflight`)
- **Evidence Branch**: `evidence/ws2-recovery-acceptance-2026-12-14`
- **Report Date**: `2026-12-14` (UTC+08:00)

---

## 1. Guardrails & Scope Compliance

- Did **not** modify `main`, PR #28 HEAD, or Workstation-1 candidate branch `fix/vnext-recovery-deployment-preflight`.
- Did **not** deploy Cloudflare Workers, upgrade Production Agent (`139c5b9`), or trigger CI.
- Did **not** expand `projects.json` permissions (`write: false`, `build: false`, `test: false`, `hostExecution: false`), enable `ALLOW_RAW_SHELL` (`false`), modify OAuth scopes, or issue/rotate tokens.
- Did **not** delete `daemon.lock`, `control.json`, `worker.lock`, `recovery.lock`, `recovery-journal.json`, `session-recovery.json`, or any existing backup/audit directory.
- Did **not** use unreviewed R06 candidate scripts on production, bypass Gateway Recovery Preflight, weaken `ipc-private-acl.ps1`, or use `AllowTrustedInherited` on Backup Root.
- Did **not** reboot or shut down Windows without explicit user interruption approval (`W2-07` remains **PENDING**).
- All logs, XML, and JSON evidence are sanitized (no `AGENT_TOKEN`, `ipcSecret`, `recoveryNonce`, `recoveryTicket`, or full `.env`).

---

## 2. Acceptance Matrix (PASS / FAIL / BLOCKED / PENDING)

| ID | Verification Item | Status | Observed Evidence / Notes |
|---|---|---|---|
| **W2-01** | Production Read-Only Diagnosis | **PASS** | Confirmed `FAIL_CLOSED` / `IPC_ACL_INVALID_BACKUP_DIR` at `2026-12-14T00:43:47.110Z`; Backup Root `C:\Users\testuser\AppData\Local\devspace-ultra-backups` had `AreAccessRulesProtected=False`; `ipc-private-acl.ps1` exited `1`; 0 reparse points; Health Monitor task not registered |
| **W2-02** | Limited Production Backup Root ACL Fix | **PASS** | Pre-checks verified (`ReparseHitsCount=0`, `ParentUntrustedReplaceCount=0`, `BackupRootOwnerTrusted=True` (`BUILTIN\Administrators`), `BackupRootUntrustedAceCount=0`); applied non-recursive DACL protection (`SetAccessRuleProtection($true, $true)`) strictly on Backup Root; official `139c5b9` `ipc-private-acl.ps1` exit `0`; `9/9` pre-existing backup files SHA-256 unchanged |
| **W2-03** | Production Agent Recovery & 10m Stability | **PASS** | Triggered `DevSpaceUltra_LocalAgent`; Case 3 Cross-Boot Recovery authorized (`epoch=2`, `reboot-recovery-2026-12-14T08-26-40-785Z-5a651e3c`); journal `9b49ba8f0928bed23401877dc3582969` `COMMITTED` (`session=8aad529d-037f-41b0-914c-eb7ab612dde8`); single Daemon (`16156`), single Worker (`26932`), native shutdown watcher (`6892`) + lifecycle guard (`2976`), single TCP `:443` (`172.67.136.236`); continuous `HEARTBEAT_ACK` verified up to `uptimeMs=642599` (>10m), `consecutiveRapidExits=0` |
| **W2-04** | Production Read-Only MCP Permissions | **PASS** | Verified `ALLOW_RAW_SHELL=false`, all 3 `projects.json` projects read-only, 8/8 `local:read` capabilities (`list_projects`, `project_status`, `git_status`, `list_directory`, `read_file`, `find_files`, `search_text`, `find_repositories`) positive pass, 7/7 write/exec/path-escape negative checks denied fail-closed; remote ChatGPT MCP client check pending external verification |
| **W2-05** | Independent R06 Verification Prep | **PASS** | Prepared Medium-IL detached worktree (`3939cc5c`) outside Low-IL `C:\project\MCP`; verified ARM64 Node `v24.18.0`, `.NET FrameworkArm64` `csc.exe`, `shutdown-watcher-arm64.exe` build & `-VerifyOnly`, PS 5.1 AST `14/14` 0 errors, `gh 2.96.0`, and `r06-recovery-deployment-preflight.test.ts` `9/9` PASS |
| **W2-06** | Final R3 Cross-Device Acceptance | **PASS** | Detached HEAD `b7f676ce26374dfba64e978650f26926fa7b2d70` verified on Workstation-2 (`win32/arm64`, Node `v24.18.0`): Root Build/Pack (`0`), vNext Build (`0`), Dist Parity (`0`), PS AST `14/14` (`0` errors), ARM64 Shutdown Watcher (`0`), R06 `24/24` (`0`), Issue #29 `57/57` (`0`), Issue #31 `34/34` on retry (`0`, initial `Test6-F01` race `33/34` exit `1` documented), `run-all-tests.ts` `53/53` suites / `813/813` (`0`); formal `139c5b9` live & read-only MCP intact. See [`W2-06_FINAL_R3_ACCEPTANCE_REPORT.md`](W2-06_FINAL_R3_ACCEPTANCE_REPORT.md) |
| **W2-07** | Restart / Cold Boot Acceptance | **PENDING** | Host readiness verified (`DevSpaceUltra_LocalAgent` `LogonTrigger` + native `shutdown-watcher-arm64.exe` + protected Backup Root); awaiting explicit user approval to interrupt work and reboot/power off |
| **W2-08** | GitHub Evidence Delivery | **PASS** | Initial W2-01–W2-05 evidence & Git-blob verified manifests pushed to `evidence/ws2-recovery-acceptance-2026-12-14` (will be updated upon W2-06 R3 completion) |

---

## 3. W2-01 — Root Cause Classification & Timeline

### 3.1 Fault Classification
- **Confirmed**: `IPC_ACL_INVALID_BACKUP_DIR` (`FAIL_CLOSED`) on `C:\Users\testuser\AppData\Local\devspace-ultra-backups` (`AreAccessRulesProtected = False`, inherited DACL from `C:\Users\testuser\AppData\Local`). Reproduced directly with official `139c5b9` `ipc-private-acl.ps1` (`ExitCode: 1`, `IPC directory DACL must be protected from inheritance.`).
- **Confirmed Absent (Current Incident)**: `IPC_ACL_INVALID` (last seen historically on `2026-12-07T08:05:10.576Z` before `agent-locks` remediation), `IPC_OWNER_NOT_LIVE`, Session Fenced, Lifecycle Guard Conflict, Recovery Journal Conflict.
- **Confirmed (Triggering Mechanism for Cross-Boot Recovery after Clean Shutdown)**: On `2026-12-11T09:38:09Z` (`OS_WM_ENDSESSION`), `agent-daemon.js` drained worker PID `46060` (`CLEAN_STOP` at `09:38:11.338Z`) and updated `control.json` (`agentPid: null`), then called `shutdownWatcherHandle.notifyDrainComplete()` before `cleanupAndExit()` finished writing `STOPPED` to `health.json` or removing `daemon.lock` / mailbox. Consequently, on `2026-12-14` boot (`kernelBootRecordId=22925`, `bootEpochFingerprint=b1862688...`), residual `daemon.lock` (`bootEpochFingerprint=57d47bba...`) triggered Case 3 Cross-Boot Recovery, which passed Gateway preflight and failed closed in `createBackupDirectories()`.

### 3.2 Timeline (UTC / UTC+08:00)

| Time (UTC) | Time (UTC+08:00) | Event |
|---|---|---|
| `2026-12-03` / `2026-12-07` | `2026-12-03` / `2026-12-07` | Upgrade backups (`pre-df8152f-20261203`, `pre-139c5b9-20261207`) and `acl-remediation-20261207` existed under `C:\Users\testuser\AppData\Local\devspace-ultra-backups`; parent Backup Root retained inherited DACL (`AreAccessRulesProtected=False`). |
| `2026-12-11 09:38:06.918` | `2026-12-11 17:38:06` | Last Gateway Heartbeat reported before power-off. |
| `2026-12-11 09:38:09.747` | `2026-12-11 17:38:09` | User32 Event `1074` (`StartMenuExperienceHost.exe` power off by `TESTPC\testuser`); daemon received `WM_QUERYENDSESSION` / `WM_ENDSESSION(TRUE)` and drained worker PID `46060` (`CLEAN_STOP` at `09:38:11.338Z`). |
| `2026-12-11 09:38:29.562` | `2026-12-11 17:38:29` | Kernel-General Event `13`: OS shutdown completed (`Kernel-Power 109`). |
| `2026-12-14 00:43:10.030` | `2026-12-14 08:43:10` | Windows cold boot (`Kernel-General 12`, `kernelBootRecordId=22925`, `prefetchBootId=17`). |
| `2026-12-14 00:43:35` | `2026-12-14 08:43:35` | `DevSpaceUltra_LocalAgent` triggered (`LastTaskResult=0` after fail-closed exit). |
| `2026-12-14 00:43:47.142` | `2026-12-14 08:43:47` | Daemon logged `[DAEMON][FAIL_CLOSED] IPC_ACL_INVALID_BACKUP_DIR. Operator audit required.` and wrote `recovery-diagnostic.json`. |
| `2026-12-14 ~08:25` | `2026-12-14 ~16:25` | W2-01 diagnosis & W2-02 pre-checks passed; protected DACL applied to Backup Root; `ipc-private-acl.ps1` exited `0`; `9/9` backup files SHA-256 unchanged. |
| `2026-12-14 08:26:37` | `2026-12-14 16:26:37` | W2-03 triggered `DevSpaceUltra_LocalAgent`; Case 3 Cross-Boot Recovery authorized (`epoch=2`), archived residuals to `reboot-recovery-2026-12-14T08-26-40-785Z-5a651e3c`, started Daemon `16156` + Worker `26932` + Watcher `6892` + Guard `2976`, committed journal `9b49ba8f0928bed23401877dc3582969`. |
| `2026-12-14 08:26:55`–`08:37:26` | `2026-12-14 16:26:55`–`16:37:26` | Continuous `HEARTBEAT_ACK` verified through `uptimeMs=642599` (>10 minutes), `consecutiveRapidExits=0`. |

---

## 4. W2-02 — Backup Root ACL Before / After

- **Target**: `C:\Users\testuser\AppData\Local\devspace-ultra-backups`
- **Reparse Points (Target, Ancestors, Children)**: `0`
- **Parent (`C:\Users\testuser\AppData\Local`)**: Owner `BUILTIN\Administrators` (`S-1-5-32-544`), `0` untrusted replacement permissions (`CodexSandboxOffline`/`CodexSandboxOnline` hold non-inherited `ReadAttributes` only).
- **Before**:
  - `Owner`: `BUILTIN\Administrators` (`S-1-5-32-544`)
  - `AreAccessRulesProtected`: `False`
  - `SDDL`: `O:BAG:S-1-5-21-2698635606-195122065-1297062025-513D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;S-1-5-21-2698635606-195122065-1297062025-1000)`
- **After**:
  - `Owner`: `BUILTIN\Administrators` (`S-1-5-32-544`, preserved untouched)
  - `AreAccessRulesProtected`: `True`
  - `SDDL`: `O:BAG:S-1-5-21-2698635606-195122065-1297062025-513D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;S-1-5-21-2698635606-195122065-1297062025-1000)`
  - Official `ipc-private-acl.ps1` Exit Code: `0`
  - Existing backup files (`9/9`) SHA-256 mismatches: `0`

---

## 5. W2-03 & W2-04 — Recovery, Stability & Read-Only Permissions

- **Recovered Process Tree (`instanceId=62d14cc9cd7272f210b4350f7bc94958`)**:
  - `wscript.exe` (`PID 21520`) -> `agent-daemon.js` (`PID 16156`) ->
    - `shutdown-watcher-arm64.exe --lifecycle-guard` (`PID 2976`)
    - `shutdown-watcher-arm64.exe` (`PID 6892`)
    - `agent-cli.js --supervised-recovery-delay-ms 0 --recovery-mode` (`PID 26932`)
  - Single outbound TCP `:443` connection (`192.168.183.242:58232 -> 172.67.136.236:443`, `OwningProcess=26932`).
  - Final stability check (`2026-12-14T08:37:26.081Z`): `uptimeMs=642599`, `gatewayConnection.state=HEARTBEAT_ACK`, `ageMs=415`, `recentAck=true`, `consecutiveRapidExits=0`, `recoveryPendingCommit=false`.
- **Read-Only MCP Permissions (`W2-04`)**:
  - `.env`: `ALLOW_RAW_SHELL=false`, `AGENT_ID=win11-arm64-node2`, `AGENT_NAME=Workstation-2`, `GATEWAY_URL=wss://devspace-ultra-gateway.abdul-hsu.workers.dev/ws/agent`.
  - `projects.json`: `mcp-newpc-smoke`, `sandbox`, `astor-tuneup-nextgen` — all `{read: true, write: false, test: false, build: false, hostExecution: false}`.
  - `TaskExecutor` non-destructive local verification: `8/8` read-only capabilities passed; `7/7` write/patch/mkdir/test/build/raw_shell/path-escape checks denied fail-closed.

---

## 6. W2-05 — Workstation-2 Native Environment Observations (R06 R2 Baseline)

1. **Low Integrity Level Path Restriction (`C:\project\MCP`)**:
   - `icacls` confirms `C:\project\MCP` carries `Mandatory Label\Low Mandatory Level:(I)(OI)(CI)(NW)`.
   - Per Phase 7 WS2 verification and confirmed here, `.NET Framework 4.0` `shutdown-watcher-arm64.exe` fails self-probe (`0x8007045A`) if built/executed under Low-IL paths. All R06 independent verification runs on Workstation-2 must execute in a Medium-IL isolated worktree (e.g., conversation `scratch\r06-verify`) without modifying `C:\project\MCP` ACLs.
2. **Workstation-2 Sandbox ACEs (`AppData\Local`, `.devspace-ultra`)**:
   - `C:\Users\testuser\AppData\Local` contains non-inherited `TESTPC\CodexSandboxOffline:(RA)` and `TESTPC\CodexSandboxOnline:(RA)` (`ReadAttributes`); `C:\Users\testuser\.devspace-ultra` contains `TESTPC\CodexSandboxUsers:(OI)(CI)(RX)`. Neither grants `DeleteSubdirectoriesAndFiles`, `ChangePermissions`, or `TakeOwnership`, and both are confirmed compatible with R06 `ipc-private-acl.ps1`, `preflight-service-dirs.js`, and `migrate-private-dir-acl.ps1`.
3. **R2 Baseline Pre-Flight Verification (`3939cc5c`)**:
   - Native ARM64 Node `v24.18.0` (`win32/arm64`), `.NET FrameworkArm64\v4.0.30319\csc.exe` (`build-shutdown-watcher.ps1 -Arch arm64` + `-VerifyOnly`), PS 5.1 AST (`14/14` 0 errors), and `r06-recovery-deployment-preflight.test.ts` (**9 passed / 0 failed**) all verified cleanly in the Medium-IL isolated worktree with zero leftover `dsu-*` directories or test Scheduled Tasks.

---

## 7. Artifact Index

- [`WORKSTATION2_RECOVERY_ACCEPTANCE_REPORT.md`](WORKSTATION2_RECOVERY_ACCEPTANCE_REPORT.md)
- [`SHA256SUMS.json`](SHA256SUMS.json)
- [`MANIFEST.sha256`](MANIFEST.sha256)
- [`../raw-logs/ws2-agent-daemon-2026-12-11-to-14.sanitized.log`](../raw-logs/ws2-agent-daemon-2026-12-11-to-14.sanitized.log)
- [`../raw-logs/ws2-ancestors-and-dirs-before.json`](../raw-logs/ws2-ancestors-and-dirs-before.json)
- [`../raw-logs/ws2-backup-root-acl-before.json`](../raw-logs/ws2-backup-root-acl-before.json)
- [`../raw-logs/ws2-backup-root-acl-after.json`](../raw-logs/ws2-backup-root-acl-after.json)
- [`../raw-logs/ws2-recovery-journal-2026-12-14.sanitized.json`](../raw-logs/ws2-recovery-journal-2026-12-14.sanitized.json)
- [`../raw-logs/ws2-scheduled-task-2026-12-14.sanitized.xml`](../raw-logs/ws2-scheduled-task-2026-12-14.sanitized.xml)
- [`../raw-logs/ws2-readonly-capabilities-2026-12-14.json`](../raw-logs/ws2-readonly-capabilities-2026-12-14.json)
- [`../raw-logs/ws2-r06-r2-baseline-check-2026-12-14.log`](../raw-logs/ws2-r06-r2-baseline-check-2026-12-14.log)
- [`../raw-logs/ws2-stability-10m-2026-12-14.json`](../raw-logs/ws2-stability-10m-2026-12-14.json)
