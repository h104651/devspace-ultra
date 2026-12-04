# Workstation-1 — Post-Reboot Recovery & Root Cause Analysis (2026-12-04)

- **Repository**: `h104651/devspace-ultra`
- **Production Release Commit**: `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`
- **Evidence Branch**: `evidence/ws1-post-reboot-recovery-2026-12-04`
- **Host / Device**: `Workstation-1` (`TESTPC`, `win32/arm64`, Device ID `win11-arm64-workstation`)
- **Cloudflare Gateway**: `devspace-ultra-gateway` (Active Deployment `ebc0f281-7274-4486-bc60-1bf1b3a1bc3f`, 100% -> Version `#103` `20a944b9-9492-42a8-8f72-5eb758bddcf0`)
- **Incident Timestamp**: `2026-12-03 17:39:35 +08:00` (OS Reboot) / `2026-12-03 17:40:44 +08:00` (Fail-Closed Launch)
- **Recovery Timestamp**: `2026-12-04 14:53:31 +08:00` (`2026-12-04T06:53:31Z`)
- **Verdict**: **RECOVERED & VERIFIED (PASS)**

---

## 1. Executive Summary & Root Cause

On `2026-12-03 17:39:35 +08:00`, Windows on `Workstation-1` initiated an unplanned restart (`User32` Event ID `1074`, `StartMenuExperienceHost.exe`, `Other (Unplanned)`, `0x0`, Restart). Because the running production agent daemon (`agent-daemon.js` PID `21344`, worker `agent-cli.js` PID `11380`, launched at `2026-12-03T02:24:33Z` via windowless `wscript.exe` / `launch-daemon.vbs`) was terminated by the OS reboot without executing `cleanupAndExit()` / `removeOwnControlFile()`, four device-scoped state records remained on disk after the reboot:

1. `<USER_HOME>\.devspace-ultra\agent-control\9d966232...daemon.lock`
2. `<USER_HOME>\.devspace-ultra\agent-control\9d966232...control.json`
3. `<USER_HOME>\.devspace-ultra\agent-control\9d966232...health.json` (still showing `WORKER_RUNNING`)
4. `<USER_HOME>\.devspace-ultra\agent-locks\9d966232...lock`

Following reboot (`Kernel-General` Event ID `12` at `2026-12-03 17:40:00 +08:00`; `Win32_OperatingSystem.LastBootUpTime = 2026-12-03 17:39:32` after `-26553 ms` NTP time adjustment at `17:40:53 +08:00`), Scheduled Task `DevSpaceUltra_LocalAgent` (`LogonTrigger`, `Delay=PT10S`) triggered at `2026-12-03 17:40:35 +08:00`. `agent-daemon.js` attempted to claim exclusive ownership via `fs.writeFileSync(ownerPath, ownerRecord, { flag: 'wx', mode: 0o600 })` (`vnext/scripts/windows/agent-daemon.js:165`), encountered `EEXIST` due to the residual `.daemon.lock`, logged:

```text
[2026-12-03T09:40:44.770Z] [DAEMON][FAIL_CLOSED] Duplicate or unreconciled daemon owner record. Operator audit required.
```

and intentionally exited with code `0` (`LastTaskResult = 0`) to prevent Windows Task Scheduler restart loops (`RestartOnFailure`). This is **expected fail-closed behavior** designed to prevent split-brain ownership or unsafe automatic lock deletion after an ungraceful termination.

After verifying zero live old processes, ruling out PID reuse, performing a read-only Cloudflare Gateway & DO SQLite inventory (`rows_written = 0`, confirming `0` unconfirmed mutations and `1` queued read-only task `task-1dfcf99abf746e4e`), and archiving only the `win11-arm64-workstation` residual records to an ACL-protected audit backup directory, the Agent was restored using the official `df8152f` `start-agent.ps1` script. `GATEWAY_ACK_RECENT`, single valid outbound WebSocket connectivity, and completion of `task-1dfcf99abf746e4e` (`local:list_projects`) were all verified.

---

## 2. Step-by-Step Verification & Audit Findings

### Step 1 — Windows Boot, Shutdown & Scheduled Task History
*(Raw sanitized evidence: [`evidence/raw-logs/ws1-post-reboot-windows-events-2026-12-04.sanitized.log`](../raw-logs/ws1-post-reboot-windows-events-2026-12-04.sanitized.log))*

- **Shutdown / Reboot Sequence (System Event Log)**:
  - `2026-12-03 17:39:35 +08:00` — `User32` Event ID `1074`: `StartMenuExperienceHost.exe` initiated restart on behalf of `<USER_PRINCIPAL>`, Reason `Other (Unplanned)`, Reason Code `0x0`, Shutdown Type `Restart`.
  - `2026-12-03 17:39:45 +08:00` — `EventLog` Event ID `6006`: Event log service stopped.
  - `2026-12-03 17:39:52 +08:00` — `Microsoft-Windows-Kernel-General` Event ID `13`: OS shutdown (`2026-12-03T09:39:52.877762700Z`).
  - `2026-12-03 17:40:00 +08:00` — `Microsoft-Windows-Kernel-General` Event ID `12`: OS boot (`2026-12-03T09:39:59.355589400Z`).
  - `2026-12-03 17:40:19 +08:00` — `EventLog` Event IDs `6009` / `6005`: Event log service started.
  - `2026-12-03 17:40:53 +08:00` — `Microsoft-Windows-Kernel-General` Event ID `1`: System clock adjusted by `-26553 ms` (`2026-12-03T09:41:20.492Z -> 2026-12-03T09:40:53.938Z`), accounting for `Win32_OperatingSystem.LastBootUpTime` reporting `2026-12-03 17:39:32`.
  - No `Kernel-Power` Event ID `41` or `EventLog` Event ID `6008` (dirty power loss) events were recorded.
- **Scheduled Task (`DevSpaceUltra_LocalAgent`)**:
  - `State`: `Ready`, `Enabled`: `True`, `Delay`: `PT10S` (`MSFT_TaskLogonTrigger`)
  - `Execute`: `C:\Windows\System32\wscript.exe`
  - `Arguments`: `"<USER_HOME>\AppData\Local\devspace-ultra-df8152f\vnext\scripts\windows\launch-daemon.vbs"`
  - `LastRunTime`: `2026-12-03 17:40:35 +08:00`, `LastTaskResult`: `0`, `NumberOfMissedRuns`: `0`
  - Note: `Microsoft-Windows-TaskScheduler/Operational` log is disabled (`IsEnabled: False`); daemon start at `2026-12-03T09:40:44.681Z` (`17:40:44.681 +08:00`) is directly corroborated by `agent-daemon.log`.

### Step 2 — Residual State & Process Metadata Inspection
*(Raw sanitized evidence: [`evidence/raw-logs/ws1-post-reboot-recovery-verification-2026-12-04.sanitized.log`](../raw-logs/ws1-post-reboot-recovery-verification-2026-12-04.sanitized.log))*

All residual state records belonged exclusively to `deviceId = win11-arm64-workstation` (SHA-256 `9d966232d4b91425a04f6f8a95a247e2be2a099cae459fa3ca1311f23ede36d5`) and `instanceId = 6666c5fe379c8612638321d7716d9f12`:

| File | Recorded PID(s) | Timestamp (`startedAt` / `recordedAt`) | Notes |
|---|---|---|---|
| `agent-control\9d966232...daemon.lock` | `daemonPid: 21344` | `1796264673611` (`2026-12-03T02:24:33.611Z`) | Blocked new daemon (`flag: 'wx'`) |
| `agent-control\9d966232...control.json` | `daemonPid: 21344`, `agentPid: 11380` | `1796264674793` (`2026-12-03T02:24:34.793Z`) | `ipcTransport: mailbox`; `ipcSecret` redacted |
| `agent-control\9d966232...health.json` | `daemonPid: 21344`, `workerPid: 11380` | `2026-12-03T02:24:40.735Z` | Stale `WORKER_RUNNING / LOCAL_LOCK_CONFIRMED` |
| `agent-locks\9d966232...lock` | `pid: 11380` | `1796264676569` (`2026-12-03T02:24:36.569Z`) | Residual worker lock (`ab1dae78...`) |
| `agent-control\9d966232...6666c5fe...ipc` | — | LastWrite `2026-12-03 10:57:24 +08:00` | Empty IPC mailbox dir (`ChildCount=0`) |

*(Three older empty `.ipc` directories from `2026-11-25`, `2026-11-26`, and `2026-12-02` had `ChildCount=0` and were left untouched.)*

### Step 3 — Process Non-Existence & PID Reuse Exclusion
- `Get-Process -Id 21344, 11380` returned zero processes.
- `Get-CimInstance Win32_Process` filtering on `devspace|agent-daemon|agent-cli|launch-daemon` and all `node.exe` / `wscript.exe` / `cscript.exe` processes confirmed **0** DevSpace agent or launcher processes running.
- Because the OS rebooted at `17:40:00 +08:00` and neither PID `21344` nor `11380` is allocated to any running process, PID reuse is definitively excluded.

### Step 4 — Read-Only Gateway & DO SQLite Inventory
*(Raw sanitized evidence: [`evidence/raw-logs/ws1-post-reboot-gateway-do-inventory-2026-12-04.sanitized.log`](../raw-logs/ws1-post-reboot-gateway-do-inventory-2026-12-04.sanitized.log))*

Using Cloudflare Workers Deployments API, public `GET /health` (`200 {"ok":true}`), and read-only Durable Objects SQLite `query/v2` (`rows_written = 0`):
- **Gateway Version**: Deployment `ebc0f281-7274-4486-bc60-1bf1b3a1bc3f` (100% -> Version `#103`, unchanged).
- **`devices`**:
  - `win11-arm64-workstation` (`Workstation-1`): `status = offline`, `lastConnectedAt = 1796283912817` (`2026-12-03T07:45:12.817Z`), `lastHeartbeatAt = 1796290722714` (`2026-12-03T09:38:42.714Z`), `revokedAt = null`.
  - `win11-arm64-node2` (`Workstation-2`): `status = online` (healthy, untouched).
- **`kill_switch_state`**: Empty (`[]`, inactive).
- **`tasks`**:
  - Exactly **1** non-terminal row across the entire DO SQLite database:
    - `taskId = task-1dfcf99abf746e4e`, `backend = local`, `capability = local:list_projects`, `requiredScope = local:read`, `status = queued`, `targetDeviceId = win11-arm64-workstation`, `createdAt = 1796356224413` (`2026-12-04T03:50:24.413Z`), `activeAttemptId = null`, `attemptsJson = "[]"`.
  - **0** `claimed`, `acknowledged`, `running`, or `retrying` tasks; **0** unconfirmed mutation tasks.
- **`audit_logs`**:
  - Last Workstation-1 disconnect: `1796290730325` (`2026-12-03T09:38:50.325Z`), `AGENT_DISCONNECT` (`sessionId = 475fe711-a7dd-49fe-97e3-e29d78ec0f9a`, `code = 1006`, `"WebSocket disconnected without sending Close frame."`), with zero subsequent active sessions prior to recovery.

### Step 5 — ACL-Protected Audit Backup Archival
- Created private audit backup directory `<USER_HOME>\AppData\Local\devspace-ultra-backups\post-reboot-audit-20261204-1453` (and `agent-control/`, `agent-locks/` subdirectories) via Windows PowerShell 5.1 running the official `ipc-private-acl.ps1 -Kind Directory -Create`.
- Verified `AreAccessRulesProtected = True`, Owner = `<USER_PRINCIPAL>`, DACL restricted exclusively to `NT AUTHORITY\SYSTEM`, `BUILTIN\Administrators`, and `<USER_PRINCIPAL>` (`FullControl`).
- Moved the 5 `win11-arm64-workstation` residual artifacts (`daemon.lock`, `control.json`, `health.json`, `6666c5fe...ipc`, and `agent-locks\...lock`) into the backup directory and verified every moved file with `ipc-private-acl.ps1 -Kind File`.
- Confirmed `ipcSecret` was never printed, logged, or copied into any report.
- Verified pre-start `ipc-control.js status --device-id win11-arm64-workstation --json` returned `CONTROL_NOT_FOUND`.

### Step 6 — Preserved Production State Verification
- **Session Recovery Budget**: `9d966232...session-recovery.json` remained absent (clean first-use budget, untouched).
- **Production `.env` & Token**: Preserved intact (`LastWriteTime = 2026-11-25 16:08:19`, `579` bytes; `AGENT_ID=win11-arm64-workstation`, `AGENT_NAME=Workstation-1`, `ALLOW_RAW_SHELL=false`, `AGENT_TOKEN` unchanged).
- **`projects.json`**: Preserved intact (`LastWriteTime = 2026-09-24 15:18:50`, `1845` bytes, 6 projects).
- **Scheduled Task**: `DevSpaceUltra_LocalAgent` (`Ready`) preserved unmodified pointing to `devspace-ultra-df8152f`.
- **Original Log**: `<USER_HOME>\AppData\Local\devspace-ultra-config\logs\agent-daemon.log` preserved intact (`12033` bytes prior to restart).

### Step 7 — Agent Recovery & Post-Recovery Verification
- Executed `<USER_HOME>\AppData\Local\devspace-ultra-df8152f\vnext\scripts\windows\start-agent.ps1` (exit code `0`):
  - `[RUNNING] Device: win11-arm64-workstation | Daemon PID: 38748 | Agent PID: 60064 | Lock Owner Verified: True`
- Verified single process chain via `Win32_Process`:
  - `wscript.exe` (PID `60300`, `launch-daemon.vbs`) -> `node.exe` (PID `38748`, `agent-daemon.js`) -> `node.exe` (PID `60064`, `agent-cli.js --supervised-recovery-delay-ms 0`)
- Verified `check-status.ps1` (exit code `0`):
  - `[TASK] DevSpaceUltra_LocalAgent : Running`
  - `[LOCAL_RUNNING] Device: win11-arm64-workstation | Name: Workstation-1 | Daemon: 38748 | Agent: 60064 | Lock owner: 60064`
  - `[GATEWAY_ACK_RECENT] 2026-12-04T06:54:16.693Z | Age: 7497 ms` (and re-verified at `2026-12-04T06:55:16.724Z | Age: 2395 ms`)
- Verified single outbound TCP `:443` connection on Worker PID `60064`: `10.2.0.2:51123 -> 172.67.136.236:443` (`Established`).
- Verified via read-only Gateway DO SQLite (`rows_written = 0`):
  - `win11-arm64-workstation`: `status = online`, `lastConnectedAt = 1796367213730` (`2026-12-04T06:53:33.730Z`), `lastHeartbeatAt = 1796367263754` (`2026-12-04T06:54:23.754Z`).
  - `win11-arm64-node2`: `status = online` (untouched).
  - Original queued read-only task `task-1dfcf99abf746e4e` (`local:list_projects`) was claimed by `win11-arm64-workstation` at `1796367216736` (`06:53:36.736Z`) and completed with **`status = succeeded`** (`attempt-1-4bb6ccb9`, `completedAt = 1796367216998`).
  - Remaining active tasks in Gateway DO SQLite: **`0`**.
  - Zero `AGENT_SESSION_SUPERSEDED` or `SESSION_FENCED_REJECT` audit errors since recovery.

---

## 3. Guardrails & Non-Impact Confirmation

- No unknown processes were force-terminated.
- No Windows ACLs were loosened; backup directory and archived records retain strict private ACLs (`SYSTEM`, `Administrators`, `<USER_PRINCIPAL>` only).
- No production source code (`df8152f`) was modified.
- Cloudflare Gateway was not redeployed; all DO SQLite queries were strict read-only `SELECT` statements (`rows_written = 0`).
- `Workstation-2` (`win11-arm64-node2`) was not modified or restarted.
- No IPC secrets or production tokens were exposed.
