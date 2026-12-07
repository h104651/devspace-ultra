# Issue #31 — Phase 3 Physical Reboot Canary Verification Evidence

- **Repository**: `h104651/devspace-ultra`
- **Branch**: `fix/vnext-issue-31-reboot-recovery`
- **Draft PR**: https://github.com/h104651/devspace-ultra/pull/32 (`OPEN`, `isDraft: true`)
- **Tested Implementation HEAD**: `7e2856f2a25e5f0ad3058a66b689d28958bfad67` (clean standalone canary clone)
- **Host / OS**: Workstation-1 (`TESTPC`, `win32/arm64`, user `TESTPC\testuser`, Scheduled Task `LogonType=Interactive`, `RunLevel=Limited`)
- **Power Policy**: `HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Power\HiberbootEnabled = 0x0` (Fast Startup disabled; existing fail-closed policy on `BootType = 1` / `2` unchanged)
- **Engineering Constraints Verified**:
  - Exact Reviewed HEAD `7e2856f2a25e5f0ad3058a66b689d28958bfad67` used throughout Canary testing.
  - Strictly isolated Release, Config, Control, Lock, Backup, Log, Device ID, Token, Persistent Gateway, and Limited User Scheduled Tasks.
  - Production `DevSpaceUltra_LocalAgent`, `devspace-ultra-df8152f`, `devspace-ultra-config`, `~/.devspace-ultra`, tokens, ACLs, and production Cloudflare Gateway untouched.
  - Zero simulated boot identities, zero manual lock deletions, zero clearing of `.session-recovery.json`, zero unconfirmed mutations.
  - Both Windows restarts executed physically by the user after explicit restart authorization.
  - PR #32 remains Draft; no merge or production deployment performed.

---

## 1. P01 — Isolated Canary Environment & ARM64 Native Helper

### 1.1 Isolation Topology

- **Canary Root (cleaned up in P04)**: `C:\Users\testuser\AppData\Local\devspace-ultra-canary-7e2856f\`
  - `release\`: standalone `git clone` checked out at `7e2856f2a25e5f0ad3058a66b689d28958bfad67` (`git status` clean, tracked `vnext/dist/` verified in sync)
  - `config\`: isolated `.env` (`ALLOW_RAW_SHELL=false`, `GATEWAY_URL=ws://127.0.0.1:14731/ws/agent`) and `projects.json` (`canary-ro-project`, strictly `read: true`, `write: false`, `test: false`, `build: false`, `hostExecution: false`)
  - `control\`, `locks\`, `backups\`: private per-user ACL directories verified via `ipc-private-acl.ps1` and injected in process-only scope (`launch-daemon.vbs` and `canary-ctl.ps1`) via `DEVSPACE_AGENT_CONTROL_DIR`, `DEVSPACE_AGENT_LOCK_DIR`, `DEVSPACE_AGENT_BACKUP_DIR`
  - `gateway\`: persistent local `GatewayServer` (`127.0.0.1:14731`, `STORAGE_DIR=...\gateway\storage`) surviving Windows reboots
- **Canary Read-Only Device**:
  - `deviceId`: `canary-issue31-ws1-readonly` (`name`: `Canary-Issue31-WS1-RO`, `deviceHash`: `b0808a1096e0e80971bd0a5a9739402e336c717ff91774d5979806d9180aee44`)
  - Authorized scopes: `local:read`, `artifacts:read`
  - Read-only fixture: `canary-sample.txt` (`81` bytes, SHA-256 `08668ec62625566e977c1b4dcaea9e2c46afb6ff1068987951530672109c89a6`)
- **Isolated Scheduled Tasks** (`TESTPC\testuser`, `Interactive`, `Limited`):
  - `DevSpaceUltra_Canary_Gateway_Issue31` (`AtLogOn`, +0s)
  - `DevSpaceUltra_Canary_Issue31` (`AtLogOn`, +10s)

### 1.2 ARM64 Native Helper Provisioning

Verified via `vnext/scripts/windows/provision-native-helper.ps1 -Arch arm64` (`[PROVISION_OK]`):

| Field | Value |
|---|---|
| Binary Path (Canary) | `...\release\vnext\dist\windows\shutdown-watcher-arm64.exe` |
| Manifest Path (Canary) | `...\release\vnext\dist\windows\shutdown-watcher-arm64.manifest.json` |
| `arch` / `platformFlag` | `arm64` / `/platform:anycpu` |
| `compiler` | `C:\Windows\Microsoft.NET\FrameworkArm64\v4.0.30319\csc.exe` |
| `commit` | `7e2856f2a25e5f0ad3058a66b689d28958bfad67` |
| `sourceSha256` (`shutdown-watcher.cs`) | `6091087304a67cee615cb8f9f9096584cc7edceea1e5d839830f283073d000d4` |
| `binarySha256` | `5a9c4b6b7449536c734c27ec2cb9e89c130bd18e39bcaab623b4000649a863d7` |
| `builtAt` | `2026-12-07T06:45:45.6378285Z` |

### 1.3 P01 Functional & Start/Stop Checks

- Read-only tasks before Reboot 1:
  - `task-d5d69b90884f9a3a` (`local:list_projects`) -> `succeeded`
  - `task-4476b12fc1c7edcb` (`local:read_file`, `canary-sample.txt`) -> `succeeded`, SHA-256 `08668ec62625566e977c1b4dcaea9e2c46afb6ff1068987951530672109c89a6`
- Write-denial check:
  - `task-960169c160679624` (`local:write_file`, `should-fail.txt`) -> remained `queued` (unclaimable by read-only device; `should-fail.txt` never created; cancelled cleanly at `1796626059957`)
- IPC Start/Stop test (`canary-ctl.ps1 -Action stop` then `start`):
  - Worker `55172` stopped cleanly at `06:47:42.007Z` (`code=0`, `CLEAN_STOP`, `lockRetained=false`)
  - Restart logged `[DAEMON][CLEAN_START] Verified prior clean shutdown (v2, instance=1a764b3df8620170c449a6055c3dbe49, reason=OPERATOR_STOP)` at `06:47:44.812Z`, started Daemon `44912` (`CreationFileTime=134410996631426295`, `instanceId=175042385bc5c25e167f86884da0cc4e`) and Worker `9620` (`CreationFileTime=134410996655786948`), and achieved `[GATEWAY_ACK_RECENT]`.

---

## 2. Physical Boot & Windows Event Log Timeline (Both Reboots)

| Phase / Boot | `kernelBootRecordId` | `kernelStartTimeUtc` | `kernelBootTypeRecordId` | `kernelBootType` | `eventLogStartRecordId` | `prefetchBootId` | `bootEpochFingerprint` |
|---|---|---|---|---|---|---|---|
| Baseline (P01) | `202444` | `2026-12-03T09:39:59.3555894Z` | `202452` | `0` | `202434` | `59` | `6ebc9284d85c87db3835d77b133c41039f1832f2a14d61eb8af1ac28995206ab` |
| Reboot 1 (P02) | `205077` | `2026-12-07T06:50:42.4553624Z` | `205085` | `0` | `205066` | `60` | `10807f615b0529f3c1332711899bc8b9d3379255a04751f8a1a9dff8742c58cb` |
| Reboot 2 (P03) | `205352` | `2026-12-07T07:03:10.4080416Z` | `205360` | `0` | `205337` | `61` | `c20c3992ab3301662d07c5613b362d48c470c67a2f3fef2a0f4bf3750606205e` |

### System Event Log Excerpts

- **Reboot 1 (P02)**:
  - `RecId=205054` (`14:50:11.111+08:00`, `User32/1074`): `StartMenuExperienceHost.exe` initiated restart for `TESTPC\testuser`.
  - `RecId=205058` (`14:50:17.759+08:00`, `EventLog/6006`): EventLog stopped.
  - `RecId=205076` (`14:50:23.875+08:00`, `Microsoft-Windows-Kernel-General/13`): OS shutdown `2026-12-07T06:50:23.875633800Z`.
  - `RecId=205077` (`14:50:42.901+08:00`, `Microsoft-Windows-Kernel-General/12`): OS boot `2026-12-07T06:50:42.455362400Z`.
  - `RecId=205085` (`14:50:42.901+08:00`, `Microsoft-Windows-Kernel-Boot/27`): `BootType = 0x0`.
  - `RecId=205066` (`14:50:57.567+08:00`, `EventLog/6005`): EventLog started.
- **Reboot 2 (P03)**:
  - `RecId=205331` (`15:02:34.075+08:00`, `User32/1074`): `StartMenuExperienceHost.exe` initiated restart for `TESTPC\testuser`.
  - `RecId=205333` (`15:02:38.252+08:00`, `EventLog/6006`): EventLog stopped.
  - `RecId=205348` (`15:02:43.243+08:00`, `Microsoft-Windows-Kernel-Power/109`): Kernel Power Action Reboot.
  - `RecId=205351` (`15:02:44.859+08:00`, `Microsoft-Windows-Kernel-General/13`): OS shutdown `2026-12-07T07:02:44.859154700Z`.
  - `RecId=205352` (`15:03:10.851+08:00`, `Microsoft-Windows-Kernel-General/12`): OS boot `2026-12-07T07:03:10.408041600Z`.
  - `RecId=205360` (`15:03:10.851+08:00`, `Microsoft-Windows-Kernel-Boot/27`): `BootType = 0x0`.
  - `RecId=205337` (`15:03:25.353+08:00`, `EventLog/6005`): EventLog started.

---

## 3. P02 — Real Normal Windows Restart Verification (8/8 PASS)

| # | Criterion | Verification Evidence | Result |
|---|---|---|---|
| 1 | Real `WM_QUERYENDSESSION` / `WM_ENDSESSION` | `agent-daemon.log`: `06:50:11.230Z` `[DAEMON][OS_SHUTDOWN] WM_QUERYENDSESSION received (responded TRUE)` followed at `06:50:11.231Z` by `WM_ENDSESSION(TRUE) confirmed; draining local agent (timeout=3500ms)`. | **PASS** |
| 2 | Graceful Shutdown result | Worker `9620` disconnected WS session `98ceb068-28b0-4214-bcd7-424d88db669e` (`audit_log.jsonl` `1796626211237`), released worker `.lock`, and exited cleanly at `06:50:11.568Z` (`code=0, reason=CLEAN_STOP, lockRetained=false`). *(Operational observation below: OS terminated console processes after `notifyDrainComplete()` unblocked `WM_ENDSESSION` before `cleanupAndExit()` unlinked `.daemon.lock`/`.control.json`; Layer-2 cleanly recovered the control residuals on boot `205077` without any worker `.lock` retained.)* | **PASS** |
| 3 | Real Windows boot events & Boot Identity | Boot transitioned `202444` -> `205077` (`Kernel-General/12` `2026-12-07T06:50:42.4553624Z`, `Kernel-Boot/27` `BootType=0x0`, `prefetchBootId=60`). | **PASS** |
| 4 | Logon Scheduled Task auto-trigger | `DevSpaceUltra_Canary_Gateway_Issue31` (`LastRunTime=2026-12-07T14:50:58`, `Running`, `267009`) & `DevSpaceUltra_Canary_Issue31` (`LastRunTime=2026-12-07T14:51:07`, `Running`, `267009`). | **PASS** |
| 5 | Automatic agent online | Agent started at `06:51:09.066Z`, completed Layer-2 recovery (`epoch=1`, journal `b165aafbfe4b171629bf91b50aa99172`, `reboot-recovery-2026-12-07T06-51-12-273Z-17504238`), and registered session `25bab35e-f702-4a56-a422-02925b5fd7be` (`committedAt=1796626277665`) with zero manual intervention. | **PASS** |
| 6 | Single valid Daemon/Worker & Session | Single Gateway (`wscript 5948`, `run-gateway 11004`, `gateway-cli 15884`), single Canary Daemon (`3960`, `FT=134410998678931283`), Lifecycle Guard (`17200`, `FT=134410998698378884`), Shutdown Watcher (`16728`, `FT=134410998746324105`), Worker (`8524`, `FT=134410998748211986`), and single online device session. | **PASS** |
| 7 | `GATEWAY_ACK_RECENT` | `canary-ctl.ps1 -Action status` (`EXIT=0`) reported `[GATEWAY_ACK_RECENT] 12/07/2026 06:54:57 \| Age: 1905 ms`. | **PASS** |
| 8 | Read-only test task execution | `task-d6cdb07c8db1cf53` (`local:read_file`, `canary-sample.txt`) succeeded (`claimedAt=1796626518416`, `completedAt=1796626518462`, SHA-256 unchanged). | **PASS** |

**Shutdown Timing Note Observed in P02**:
In `agent-daemon.js` (`startOptionalShutdownWatcher`), `notifyDrainComplete()` unblocks `ShutdownListenerWindow.WndProc` immediately after worker exit (`STOP_COMPLETE`), causing `shutdown-watcher.exe` to return from `WM_ENDSESSION` and exit its message loop while Windows is shutting down. Windows therefore terminated the console daemon process before `cleanupAndExit()` completed removing `.daemon.lock`/`.control.json` and writing `STOPPED` to `.health.json`. Because Layer-1 had already drained the worker and released the worker `.lock`, Layer-2 (`recovery-transaction.js`) deterministically audited and archived those 4 control files (`daemon.lock`, `control.json`, `health.json`, empty `.ipc`, zero worker `.lock`) on Boot `205077` into `backups\reboot-recovery-2026-12-07T06-51-12-273Z-17504238`.

---

## 4. P03 — Real Cross-Boot Residual Lock Recovery Verification (10/10 PASS)

### 4.1 Pre-Reboot Fault Injection & Invariants (`2026-12-07T14:57:16+08:00` / `06:57:16Z`)

- Only verified isolated Canary Agent processes (verified via `CommandLine` and `StartTime.ToFileTimeUtc()`) were forcefully terminated:
  - Worker `agent-cli.js`: PID `8524` (`CreationFileTime=134410998748211986`)
  - Daemon `agent-daemon.js`: PID `3960` (`CreationFileTime=134410998678931283`)
  - Shutdown Watcher: PID `16728` (`CreationFileTime=134410998746324105`)
  - Lifecycle Guard: PID `17200` (`CreationFileTime=134410998698378884`)
  - Launcher `wscript.exe`: PID `11540` (`CreationFileTime=134410998677412584`)
- Verified pre-reboot invariants:
  - Residual files preserved untouched: Schema v2 `.daemon.lock` (`instanceId=fe86bad523735c3211c374054581be5c`, Boot `205077`), `.control.json`, `.health.json`, `.fe86bad523735c3211c374054581be5c.ipc`, and **worker `.lock`** (`pid=8524`, `CreationFileTime=134410998748211986`, `daemonInstanceId=fe86bad523735c3211c374054581be5c`).
  - Session Recovery Budget untouched (`.session-recovery.json` absent; count `0`).
  - Production `DevSpaceUltra_LocalAgent` untouched (`Ready`, `LastTaskResult=0`); zero unconfirmed mutations.
  - Persistent Canary Gateway left running; queued read-only task `task-841c5dd2ebfe5f61` (`local:read_file`, `canary-sample.txt`, `createdAt=1796626657286` / `06:57:37.286Z`, `status=queued`, `attempts=[]`) submitted while device was `offline`.

### 4.2 Post-Reboot 2 Verification (Boot `205077` -> Boot `205352`)

| # | Criterion | Verification Evidence | Result |
|---|---|---|---|
| 1 | Real cross-boot Boot Identity | `previousBootIdentity`: `kernelBootRecordId=205077` (`prefetchBootId=60`, `10807f61...58cb`) -> `targetBootIdentity`: `kernelBootRecordId=205352` (`kernelStartTimeUtc=2026-12-07T07:03:10.4080416Z`, `kernelBootType=0`, `eventLogStartRecordId=205337`, `prefetchBootId=61`, `c20c3992...205e`). | **PASS** |
| 2 | Prior Daemon / Worker death evidence | Archived residuals in `backups\reboot-recovery-2026-12-07T07-03-42-197Z-fe86bad5` record prior Daemon PID `3960` (`134410998678931283`) and prior Worker PID `8524` (`134410998748211986`); `verifyDeadPriorProcesses` verified both absent across Boot `205352`. | **PASS** |
| 3 | OS Lifecycle Guard exclusivity | Native `shutdown-watcher-arm64.exe --lifecycle-guard` PID `16652` (`CreationFileTime=134411006194705273`) acquired `Local\DevSpaceUltra-Lifecycle-*` Mutex and exclusive `.lifecycle.guard` handle for successor Daemon PID `11252` (`134411006175478389`) prior to recovery lock/preflight/archive/commit. | **PASS** |
| 4 | Gateway Recovery Preflight | Gateway `audit_log.jsonl` recorded `AGENT_RECOVERY_PREFLIGHT` (`SUCCESS`, `timestamp=1796627022020`, `phase=preflight`, `recoveryEpoch=2`, `previousInstanceId=fe86bad523735c3211c374054581be5c`, `newInstanceId=606d4fb4f62ab0e9e523564484aaf97d`); reservation issued at `issuedAt=1796627022018` (`07:03:42.018Z`). | **PASS** |
| 5 | Safe Backup & Journal | Created `backups\reboot-recovery-2026-12-07T07-03-42-197Z-fe86bad5` archiving all **5** residual files (`agent-control\...daemon.lock` `[1051B]`, `.control.json` `[1011B]`, `.health.json` `[249B]`, `.fe86bad523735c3211c374054581be5c.ipc`, and **`agent-locks\...lock` `[328B]`**) plus `recovery-journal.committed.json` (`journalId=9b0ccc6d0b04eaff354a944c3f4e97ea`, `createdAt=2026-12-07T07:03:42.782Z`). | **PASS** |
| 6 | Atomic Recovery Ticket consumption | Gateway `recovery_reservations.json` (`recoveryEpoch=2`, `ticketHash=b95762ec9de5a42cd88029affbb139ddfca7a845fc837e47e73deb3769b39060`) consumed once at `consumedAt=1796627028016` (`07:03:48.016Z`) by session `8748ec52-be3e-47f8-a900-79a53089332a` (`AGENT_AUTHENTICATE` at `1796627028053`), entering `consumed_pending_commit` fence. | **PASS** |
| 7 | Local Recovery Commit | `recovery-journal.committed.json` committed and archived at `committedAt=2026-12-07T07:03:48.274Z` (`state=COMMITTED`, `recoveryRequired=false`); `.recovery-diagnostic.json` updated `COMMITTED` (`07:03:48.602Z`); `agent-daemon.log` logged `[DAEMON][RECOVERY] Recovery journal committed for session 8748ec52-be3e-47f8-a900-79a53089332a.` (`07:03:48.612Z`). | **PASS** |
| 8 | Gateway Recovery Commit ACK | Gateway processed `AGENT_RECOVERY_COMMIT_ACK` and persisted `recovery_reservations.json` `status="committed"` at `committedAt=1796627028622` (`07:03:48.622Z`). | **PASS** |
| 9 | Read-only task claimed only AFTER commit | Pre-reboot queued task `task-841c5dd2ebfe5f61` (`createdAt=1796626657286` / `06:57:37.286Z`) was claimed at `claimedAt=1796627031638` (`07:03:51.638Z`) — **`+3,016 ms` AFTER `committedAt=1796627028622`** — and completed (`completedAt=1796627032478`, `succeeded`, `canary-sample.txt` SHA-256 unchanged). | **PASS** |
| 10 | Single session & continuous healthy heartbeat | Only 1 Gateway (`8652` / `15116` / `15792`), 1 Daemon (`11252`, `FT=134411006175478389`), 1 Worker (`16056`, `FT=134411006245476164`), 1 Lifecycle Guard (`16652`), 1 Shutdown Watcher (`9800`), 1 session (`8748ec52-be3e-47f8-a900-79a53089332a`), and continuous `[GATEWAY_ACK_RECENT]` (`07:06:58Z` Age `3550 ms`; `07:07:18Z` Age `4511 ms`). | **PASS** |

---

## 5. P04 — Process FILETIME Ledger, Cleanup & Production State

### 5.1 Canary Process FILETIME Ledger Across All 3 Boots

| Boot | Component | PID | `CreationFileTime` (UTC) | Disposition |
|---|---|---|---|---|
| Boot 0 (`202444`) | Canary Daemon (P01 #2) | `44912` | `134410996631426295` | Drained/terminated at Windows Restart 1 (`06:50:11Z`) |
| Boot 0 (`202444`) | Canary Worker (P01 #2) | `9620` | `134410996655786948` | Exited `CLEAN_STOP` (`code=0`) at `06:50:11.568Z` |
| Boot 1 (`205077`) | Canary Launcher `wscript` | `11540` | `134410998677412584` | P03 fault-injected (`06:57:16Z`) |
| Boot 1 (`205077`) | Canary Daemon | `3960` | `134410998678931283` | P03 fault-injected (`06:57:16Z`); archived in epoch=2 backup |
| Boot 1 (`205077`) | Native `--lifecycle-guard` | `17200` | `134410998698378884` | P03 fault-injected (`06:57:16Z`) |
| Boot 1 (`205077`) | Native Shutdown Watcher | `16728` | `134410998746324105` | P03 fault-injected (`06:57:16Z`) |
| Boot 1 (`205077`) | Canary Worker | `8524` | `134410998748211986` | P03 fault-injected (`06:57:16Z`); lock archived in epoch=2 backup |
| Boot 2 (`205352`) | Gateway `wscript` | `8652` | `134411006069584344` | Cleanly stopped during P04 cleanup |
| Boot 2 (`205352`) | Gateway `run-gateway.js` | `15116` | `134411006128270898` | Cleanly stopped during P04 cleanup |
| Boot 2 (`205352`) | Gateway `gateway-cli.js` | `15792` | `134411006153411273` | Cleanly stopped during P04 cleanup |
| Boot 2 (`205352`) | Canary Launcher `wscript` | `12396` | `134411006174720920` | Stopped during P04 cleanup |
| Boot 2 (`205352`) | Canary Daemon | `11252` | `134411006175478389` | Stopped cleanly via IPC (`STOP_AGENT_EXIT=0`) |
| Boot 2 (`205352`) | Native `--lifecycle-guard` | `16652` | `134411006194705273` | Released on clean stop |
| Boot 2 (`205352`) | Native Shutdown Watcher | `9800` | `134411006243903398` | Released on clean stop |
| Boot 2 (`205352`) | Canary Worker | `16056` | `134411006245476164` | Stopped cleanly via IPC (`STOP_AGENT_EXIT=0`) |

### 5.2 Canary Environment Cleanup Verification

- `canary-ctl.ps1 -Action stop` exited `0` (`Target daemon and worker exited with a clean IPC acknowledgement`).
- Canary Gateway processes stopped; `DevSpaceUltra_Canary_Issue31` and `DevSpaceUltra_Canary_Gateway_Issue31` unregistered; `C:\Users\testuser\AppData\Local\devspace-ultra-canary-7e2856f` deleted.
- Post-cleanup check: `REMAINING_CANARY_PROCS=0`, `REMAINING_CANARY_TASKS=0`, `CANARY_DIR_EXISTS=False`.

### 5.3 Production Workstation-1 / Workstation-2 Operating Status

- **Production Gateway (`/health`)**: `https://devspace-ultra-gateway.abdul-hsu.workers.dev/health` -> `{"ok": true}` (unchanged).
- **Workstation-1 (`win11-arm64-workstation`, pre-Issue31 release `devspace-ultra-df8152f`)**:
  - Scheduled Task `DevSpaceUltra_LocalAgent` remains untouched (`State=Ready`, `LastRunTime=2026-12-07T15:03:37`, `LastTaskResult=0`).
  - `C:\Users\testuser\AppData\Local\devspace-ultra-config` and `C:\Users\testuser\.devspace-ultra` remain untouched; as expected prior to deploying Issue #31, the pre-Issue31 daemon failed closed on both reboots (`[DAEMON][FAIL_CLOSED] Duplicate or unreconciled daemon owner record. Operator audit required.`) and `check-status.ps1` reports `[NOT_VERIFIED]` (`EXIT=1`).
- **Workstation-2**: Not directly accessible from Workstation-1's least-privilege agent host (no production Gateway admin/client credentials are stored on Workstation-1); production Gateway itself is healthy (`{"ok": true}`), and Workstation-2 live device connectivity should be checked from the operator Gateway client or directly on Workstation-2.
- **Draft PR #32 Status**: Confirmed `number=32`, `state=OPEN`, `isDraft=true` (`gh pr view 32`). Remains Draft pending independent review of this physical reboot evidence.
