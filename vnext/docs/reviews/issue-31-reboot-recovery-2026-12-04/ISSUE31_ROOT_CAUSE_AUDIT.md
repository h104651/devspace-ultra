# Issue #31 — Root Cause Audit (`ISSUE31_ROOT_CAUSE_AUDIT.md`)

- **Repository**: `h104651/devspace-ultra`
- **Issue**: https://github.com/h104651/devspace-ultra/issues/31
- **Frozen Base SHA**: `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf` (`origin/main`)
- **Engineering Branch**: `fix/vnext-issue-31-reboot-recovery`
- **RCA Evidence Commit**: `81ca4c34fab447537a8e0fda4f272e310f53b083` (pushed to `origin/evidence/ws1-post-reboot-recovery-2026-12-04`)
- **Audit Date**: `2026-12-04`
- **Scope**: Phase 1 Research & Design (no production source changes in this phase)

## Evidence Tag Legend

Every technical conclusion in this document is explicitly tagged:
- `[Source Code]`: Directly observed in files in `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`.
- `[Official Docs]`: Verified against Microsoft Learn / official platform specifications.
- `[Empirical Test]`: Directly observed in Workstation-1 sanitized incident logs (`81ca4c3`) or isolated tests executed on `win32/arm64` (`Node v22.23.2`, Windows 11 Build `28000`).
- `[Unverified Assumption]`: Hypothesis or untested edge case requiring Phase 2 / physical verification.
- `[Open Security Risk]`: Threat or failure mode requiring design mitigation before implementation.
- `[Decision / Rationale]`: Recommended architecture and explicit reasons rejected alternatives were excluded.

---

## 1. Incident Summary & Distinction from Issue #29

### 1.1 Observed Production Failure (2026-12-03, Workstation-1)
- `[Empirical Test]` (`81ca4c3` — `evidence/rca/WORKSTATION1_POST_REBOOT_RCA_2026-12-04.md`, `ws1-post-reboot-windows-events-2026-12-04.sanitized.log`, `ws1-post-reboot-gateway-do-inventory-2026-12-04.sanitized.log`):
  - Production release `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf` was running on `Workstation-1` (`win11-arm64-workstation`, `win32/arm64`) against Gateway deployment `ebc0f281-7274-4486-bc60-1bf1b3a1bc3f` (Version `#103`).
  - Pre-reboot daemon (`agent-daemon.js` PID `21344`, worker `agent-cli.js` PID `11380`, `instanceId = 6666c5fe379c8612638321d7716d9f12`) started at `2026-12-03T02:24:33Z`.
  - Last Gateway heartbeat for `win11-arm64-workstation` was recorded at `2026-12-03T09:38:42.714Z` (`1796290722714`), followed by WebSocket disconnect code `1006` (`WebSocket disconnected without sending Close frame`) at `2026-12-03T09:38:50.325Z`.
  - At `2026-12-03 17:39:35 +08:00`, Windows logged `User32` Event ID `1074` (`StartMenuExperienceHost.exe`, `Other (Unplanned)`, `0x0`, Shutdown Type: `Restart`), followed by `EventLog` `6006` (`17:39:45`), `Kernel-General` `13` (`17:39:52`), `Kernel-General` `12` (`17:40:00`, `StartTime = 2026-12-03T09:39:59.3555894Z`, `BootMode = 0`), and `EventLog` `6009`/`6005` (`17:40:19`). No `Kernel-Power` `41` or `EventLog` `6008` occurred.
  - At `2026-12-03 17:40:35 +08:00`, Scheduled Task `DevSpaceUltra_LocalAgent` (`LogonTrigger`, `PT10S`) launched `wscript.exe` -> `launch-daemon.vbs` -> `agent-daemon.js`.
  - At `2026-12-03 17:40:44.770 +08:00` (`2026-12-03T09:40:44.770Z`), the new daemon logged:
    `[DAEMON][FAIL_CLOSED] Duplicate or unreconciled daemon owner record. Operator audit required.`
    and exited with code `0` (`LastTaskResult = 0`).
  - At `2026-12-03 17:40:53 +08:00`, `Kernel-General` Event ID `1` recorded an NTP clock adjustment of `-26553 ms` (`09:41:20.492Z -> 09:40:53.938Z`), causing `Win32_OperatingSystem.LastBootUpTime` to report `12/03/2026 17:39:32` (`27s` earlier than actual `Kernel-General` `12` `StartTime`).
  - All 5 pre-reboot artifacts remained on disk (`daemon.lock`, `control.json`, `health.json`, empty `.ipc` mailbox directory, and worker `.lock`). `session-recovery.json` remained absent.

### 1.2 Why This Is Not Issue #29
- `[Source Code]` (`vnext/src/local-agent/client.ts:300-336`, `vnext/scripts/windows/session-recovery-budget.js:10-46`, `vnext/scripts/windows/agent-daemon.js:339-402`):
  - Issue #29 addresses **in-session Gateway authority loss** (`SESSION_FENCED: Authority missing` on WebSocket close `1008` / `1006` while the worker process stays alive or restarts under the *same* active daemon supervisor), bounded by `session-recovery-budget.js` (`60s / 120s / 300s`).
  - Issue #31 occurs **before worker spawn and before any Gateway connection**: `agent-daemon.js` fails exclusive owner creation (`ownerPath` `.daemon.lock`) at line `165` due to residual state left behind when Windows terminates the daemon and worker during an OS restart/shutdown without delivering `SIGINT`/`SIGTERM`.
  - All Issue #29 protections (session fencing, correlated heartbeat ACK, bounded recovery budget, read-only health monitor, private ACLs) must remain intact.

---

## 2. Exact Source Code Root Cause Trace

### 2.1 Launcher & Signal Delivery Gap
1. `[Source Code]` (`vnext/scripts/windows/register-agent-task.ps1:31-51`):
   - Task `DevSpaceUltra_LocalAgent` runs `C:\Windows\System32\wscript.exe "<vbsPath>"` under `-LogonType Interactive -RunLevel Limited` (`RestartCount 3`, `RestartInterval 1m`, `MultipleInstances IgnoreNew`).
2. `[Source Code]` (`vnext/scripts/windows/launch-daemon.vbs:22-23`):
   - `wscript.exe` invokes `wshShell.Run(cmd, 0, True)` (`SW_HIDE`, synchronous wait) to run `node.exe agent-daemon.js`.
3. `[Source Code]` (`vnext/scripts/windows/agent-daemon.js:584-590`, `vnext/src/cli/agent-cli.ts:270-275`):
   - Both `agent-daemon.js` and `agent-cli.js` register shutdown handlers ONLY for `SIGINT`, `SIGTERM` (plus `disconnect` and IPC `SHUTDOWN` on the child). Neither registers `SIGHUP` or `SIGBREAK`, and neither runs a Win32 message loop.
4. `[Empirical Test]` & `[Official Docs]` (verified on `win32/arm64`, `Node v22.23.2`):
   - `wscript.exe` is a `WINDOWS_GUI` subsystem (`subsystem=2`) process; `node.exe` is `WINDOWS_CUI` (`subsystem=3`) **and** dynamically loads `USER32.dll`, `GDI32.dll`, and `gdi32full.dll`.
   - Per Microsoft `SetConsoleCtrlHandler` documentation, console processes that load `user32.dll` or `gdi32.dll` are treated as Windows applications and **do not receive `CTRL_LOGOFF_EVENT` or `CTRL_SHUTDOWN_EVENT`**.
   - During Windows Restart/Shutdown/Logoff, `csrss.exe`/`winlogon.exe` terminates `wscript.exe` and `node.exe` without `agent-daemon.js` ever running `initiateGracefulShutdown()` (`agent-daemon.js:275`) or `removeOwnControlFile()` (`agent-daemon.js:241`), and without `agent-cli.js` running its `process.once('exit')` lock unlink (`agent-cli.ts:253`).

### 2.2 Unconditional Fail-Closed Owner Lock Collision
1. `[Source Code]` (`vnext/scripts/windows/agent-daemon.js:154-180`):
   - On every startup, `agent-daemon.js` generates a fresh random `instanceId` and writes:
     `ownerRecord = JSON.stringify({ daemonPid: process.pid, deviceId, instanceId, startedAt: Date.now() })`
     via `fs.writeFileSync(ownerPath, ownerRecord, { flag: 'wx', mode: 0o600 })`.
   - When `.daemon.lock` already exists from the previous boot, `flag: 'wx'` throws `EEXIST` (`agent-daemon.js:165-169`), logs `[DAEMON][FAIL_CLOSED] Duplicate or unreconciled daemon owner record. Operator audit required.`, and calls `process.exit(0)`.
   - Even if `.daemon.lock` were absent while `.control.json` remained (`agent-daemon.js:170-174`), it also exits `0` fail-closed.
   - Similarly, `agent-cli.ts:240-251` uses `fs.openSync(lockPath, 'wx', 0o600)` and exits `AGENT_EXIT_CODES.LOCK_CONFLICT` (`11`), which is in `NON_RETRYABLE_EXIT_CODES` (`vnext/src/local-agent/service-exit-codes.ts:12-18`), causing `agent-daemon.js:445-448` to exit `0`.
2. `[Source Code]` (`vnext/scripts/windows/agent-daemon.js:161`, `vnext/src/cli/agent-cli.ts:238`):
   - **Schema gap**: Current persisted records contain only `{ daemonPid, deviceId, instanceId, startedAt }` (`.daemon.lock`), `{ ..., agentPid, ipcEndpoint, ipcTransport, ipcSecret, releaseDir, configDir, lockPath }` (`.control.json`), `{ version: 1, ..., phase, reason, exitCode, recordedAt }` (`.health.json`), and `{ pid, deviceId, startedAt, nonce }` (`.lock`).
   - None of these records persist **Windows Boot Identity** or **OS-authoritative Process Creation Identity (`CreationFileTime`)**. `startedAt` is JavaScript `Date.now()` (wall-clock, NTP-mutable).

### 2.3 Gateway Reconciliation Gap
1. `[Source Code]` (`vnext/src/cloudflare/gateway-durable-object.ts:1206-1330`, `vnext/src/gateway/connection-manager.ts:103-223`, `vnext/src/storage/task-store.ts:731-869`):
   - The Gateway has no device-authenticated pre-recovery reconciliation handshake.
   - `/admin/tasks` and `/admin/devices` require `ADMIN_SECRET` (`gateway-durable-object.ts:413-449`), which the local Agent is strictly forbidden from holding (`service-exit-codes.ts:37-47`).
   - Meanwhile, WebSocket `AGENT_REGISTER` evicts stale sessions and calls `failTasksForSupersededSession()` (`gateway-durable-object.ts:1285`), which marks interrupted local mutation tasks as `stale` (`SESSION_SUPERSEDED_MUTATION_UNCERTAIN`), **yet still allows the newly connected session to register and claim subsequent tasks** without checking whether prior `stale` mutation tasks require operator audit.
   - Conversely, if the prior daemon/worker crashed or rebooted while a `local:*` mutation task was `running`, `recoverStaleTasks()` only runs on `TASK_CLAIM_POLL` (`gateway-durable-object.ts:1401`) or `claimTask` (`task-store.ts:419`), not during `initializeFromDurableStorage`? Wait: `initializeFromDurableStorage` DOES call `this.taskStore.recoverStaleTasks()` (`gateway-durable-object.ts:224`), but if the DO remained warm in memory across the device's reboot and the lease hadn't expired yet (60s default vs 50s reboot!), the task can still be `running` or `claimed` with an active lease or unacknowledged `stale` mutation when the device comes back online!

---

## 3. Baseline Verification on Frozen Base (`df8152f`)

- `[Empirical Test]` Executed `npx --no-install ts-node tests/run-issue29-windows-tests.ts` on `Workstation-1` (`win32/arm64`, `Node v22.23.2`, clean `npm ci --ignore-scripts --no-audit --no-fund`) in isolated fixture directories:
  - `git diff --exit-code -- dist/local-agent/client.js dist/cli/agent-cli.js dist/cloudflare/gateway-durable-object.js`: exit `0`
  - `runWindowsServiceStandardizationUnitTests`: `6 passed, 0 failed`
  - `runConnectionLifecycleFencingTests`: `42 passed, 0 failed`
  - `runWindowsServiceDaemonIntegrationTests`: `7 passed, 0 failed`
  - **Total**: `55 passed, 0 failed`.

---

## 4. Open Risks & Design Constraints Carried Forward

- `[Open Security Risk]` Clearing or archiving residual locks based only on PID non-existence, `Date.now()`, file `mtime`, or `LastBootUpTime` is unsafe under NTP clock shifts, Sleep/Resume, concurrent startup, and PID reuse.
- `[Open Security Risk]` Performing an unauthenticated or non-transactional HTTP preflight check before recovery introduces a TOCTOU window where another daemon, revoked token, kill switch, or active task can race between check and registration.
- `[Unverified Assumption]` Fast Startup (`HiberbootEnabled = 1`, `BootType = 1`) event emission on Windows 10/11 has not yet been tested on `Workstation-1` because `HiberbootEnabled = 0` on this host; any Phase 2 support for `BootType = 1` must remain gated behind physical Fast Startup verification or fail closed.
- `[Decision / Rationale]` Phase 2 must combine: (1) a lightweight user-session Layer-1 graceful shutdown watcher (`WM_QUERYENDSESSION`/`WM_ENDSESSION`), (2) an immutable Event-Log + Registry + Process-Creation-Time Layer-2 Boot Identity check, (3) a two-phase device-authenticated Gateway Reconciliation Handshake with single-use anti-TOCTOU ticket, and (4) an ACL-verified, journaled Recovery Transaction that archives (never deletes) residual records and preserves `.session-recovery.json`.
