# Issue #31 — Workstation-1 Production Agent Migration Evidence (2026-12-07)

- **Repository**: `h104651/devspace-ultra`
- **Issue / PR**: Issue #31 / PR #32 (Merged)
- **Target `main` SHA**: `139c5b90b319e9a3e048fd2c83e7b217375717e9`
- **Previous Rollback SHA**: `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`
- **Authorized Gateway Version**: `5818b4d4-0df6-420a-83e7-7013b8137eb3`
- **Host / OS**: `Workstation-1` (`TESTPC`, `win32/arm64`, Windows `10.0.28000`, Node `v22.23.2`)
- **Device Identity**: `win11-arm64-workstation` (`Workstation-1`)
- **Evidence Branch**: `evidence/issue31-ws1-migration-2026-12-07`
- **Verdict**: **PASS**

---

## 1. Safety Constraints & Guardrails Honored

- Did **not** reboot the workstation.
- Did **not** modify or redeploy Cloudflare Gateway.
- Did **not** elevate permissions, weaken ACLs, or change `ALLOW_RAW_SHELL=false` / `projects.json` / `.env` / `AGENT_ID` / `AGENT_TOKEN`.
- Did **not** touch or modify PR #28 (`feat/vnext-local-development-capabilities`).
- Did **not** delete Schema v1 residual lock/control files directly (all moved to an ACL-protected private backup directory).
- Did **not** clear or modify Session Recovery Budget (`.session-recovery.json` remained absent).

---

## 2. Workstation-1 Migration Execution Summary

### 2.1 Legacy Process & Schema v1 Lock Audit
- Confirmed `0` live `agent-daemon.js`, `agent-cli.js`, `launch-daemon.vbs`, or `shutdown-watcher` processes on the host; prior PIDs `38748` (Daemon) and `60064` (Worker) from `2026-12-04` were absent.
- Prior `df8152f` Scheduled Task runs at `2026-12-07T06:51:09Z` and `2026-12-07T07:03:38Z` had exited fail-closed (`0`) with `[DAEMON][FAIL_CLOSED] Duplicate or unreconciled daemon owner record. Operator audit required.`.
- Audited Schema v1 residual artifacts under `<USER_HOME>\.devspace-ultra\`:
  - `agent-control\9d966232...daemon.lock` (`daemonPid=38748`, Schema v1)
  - `agent-control\9d966232...control.json` (`daemonPid=38748`, `agentPid=60064`, `ipcSecret` redacted)
  - `agent-control\9d966232...health.json` (`WORKER_RUNNING`, `2026-12-04T06:53:35.532Z`)
  - `agent-locks\9d966232...lock` (`pid=60064`, Schema v1)
  - 4 empty `.ipc` mailbox directories (`04033...`, `07d3f...`, `4557c...`, `ce253...`)

### 2.2 Private ACL-Protected Backup Archival
- Created `<USER_HOME>\AppData\Local\devspace-ultra-backups\pre-139c5b9-20261207` (with `agent-control/` and `agent-locks/`) via Windows PowerShell 5.1 `ipc-private-acl.ps1 -Kind Directory -Create`.
- Verified `AreAccessRulesProtected = True` and DACL restricted solely to `NT AUTHORITY\SYSTEM`, `BUILTIN\Administrators`, and `<USER_PRINCIPAL>`.
- Moved all 8 residual items into the backup directory without deletion and verified every moved item via `ipc-private-acl.ps1`.
- Exported pre-switch `DevSpaceUltra_LocalAgent.xml`, `service-config-df8152f.json`, and `version-info.json` into the same backup directory; retained `devspace-ultra-df8152f` intact for rollback.

### 2.3 Independent Release Build & ARM64 Native Helper
- Cloned standalone release `<USER_HOME>\AppData\Local\devspace-ultra-139c5b9` detached at exact `main` SHA `139c5b90b319e9a3e048fd2c83e7b217375717e9`.
- Executed `npm install --ignore-scripts --no-audit --no-fund --no-save` and `npm run build` in `vnext/`.
- Verified `git diff --exit-code` on critical `dist/` artifacts (`0`) and `git diff --ignore-cr-at-eol --stat` empty (zero semantic diff).
- Provisioned and verified ARM64 Native Helper (`provision-native-helper.ps1 -Arch arm64`):
  - Binary: `vnext\dist\windows\shutdown-watcher-arm64.exe`
  - Compiler: `C:\Windows\Microsoft.NET\FrameworkArm64\v4.0.30319\csc.exe` (`/platform:anycpu`)
  - `sourceSha256`: `6091087304a67cee615cb8f9f9096584cc7edceea1e5d839830f283073d000d4`
  - `binarySha256`: `e4c0178db8f5ac30541eeccea16652de0f69550fbf1d705260b8ecbcfbbdb9d3`
  - Host `FILETIME` probe passed (`[PROVISION_OK]`).

### 2.4 Scheduled Task Switch & Preserved Configuration
- Created BOM-free UTF-8 `service-config.json` in `devspace-ultra-139c5b9\vnext\scripts\windows` pointing to `devspace-ultra-config` and verified `service-config.js` resolution (`deviceId=win11-arm64-workstation`).
- Executed `register-agent-task.ps1 -ReplaceExisting`.
- Sanitized XML diff ([pre-switch](../raw-logs/ws1-issue31-task-pre-switch.sanitized.xml) vs [post-switch](../raw-logs/ws1-issue31-task-post-switch.sanitized.xml)) confirms only `<Arguments>` and `<WorkingDirectory>` updated from `devspace-ultra-df8152f` to `devspace-ultra-139c5b9`; `InteractiveToken`, `Limited`, `Delay=PT10S`, `IgnoreNew`, `RestartOnFailure=3/1m` unchanged.
- `.env` (`2026-11-25`) and `projects.json` (`2026-09-24`, 6 projects) preserved unmodified; rollback readiness captured in [`ws1-issue31-rollback-readiness.json`](../raw-logs/ws1-issue31-rollback-readiness.json).

### 2.5 Startup, Single Session & `GATEWAY_ACK_RECENT`
- Started via `start-agent.ps1` (`[RUNNING] Device: win11-arm64-workstation | Daemon PID: 6460 | Agent PID: 11152 | Lock Owner Verified: True`).
- Verified single process hierarchy:
  - `wscript.exe` (PID `2292`) -> `node.exe` `agent-daemon.js` (PID `6460`, `CreationFileTime=134411038133229751`)
  - `shutdown-watcher-arm64.exe --lifecycle-guard` (PID `12960`)
  - `shutdown-watcher-arm64.exe` (PID `21120`, `hwnd=5374144`)
  - `node.exe` `agent-cli.js` (PID `11152`, `CreationFileTime=134411038146650652`)
- Verified Schema v2 `.daemon.lock` and `.lock` with matching `bootEpochFingerprint` (`c20c3992ab3301662d07c5613b362d48c470c67a2f3fef2a0f4bf3750606205e`) and `CreationFileTime` values.
- Verified single outbound TCP `:443` connection (`192.168.183.212:51655 -> 172.67.136.236:443`, `Established`).
- Verified continuous `GATEWAY_ACK_RECENT` via `check-status.ps1` and `ipc-control.js status` across 3+ minutes (`uptimeMs=195919`, `consecutiveRapidExits=0`, `recoveryPendingCommit=false`, `lastAckAt=2026-12-07T08:00:06.624Z`, `ageMs=3795`).

### 2.6 Read-Only MCP & Permission Boundary Acceptance
*(Raw log: [`evidence/raw-logs/ws1-issue31-migration-2026-12-07.sanitized.log`](../raw-logs/ws1-issue31-migration-2026-12-07.sanitized.log))*

- **Gateway Public & Fail-Closed Probes**:
  - `GET /health` -> `200 {"ok":true}`
  - `GET /.well-known/oauth-authorization-server` -> `200`
  - `GET /.well-known/oauth-protected-resource/mcp` -> `200`
  - `POST /mcp` (unauthenticated) -> `401` with `WWW-Authenticate` challenge
- **Read-Only `TaskExecutor` Verification** (`ALLOW_RAW_SHELL=false`, least-privilege host without `CLIENT_TOKEN`/`ADMIN_SECRET`):
  - Positive checks passed across all 8 read-only capabilities (`local:list_projects`, `local:project_status`, `local:list_directory`, `local:find_files`, `local:search_text`, `local:git_status`, `local:find_repositories`, `local:read_file`).
  - Negative checks fail-closed: `local:raw_shell` -> `RAW_SHELL_DENIED`; path traversal (`../../devspace-ultra-config/.env`) -> `LOCAL_PROJECT_PATH_ESCAPE`.

### 2.7 D07 — Clean Stop & Restart Acceptance (`2026-12-07T16:07–16:11+08:00`)
*(Raw log: [`evidence/raw-logs/ws1-issue31-d07-stop-restart-2026-12-07.sanitized.log`](../raw-logs/ws1-issue31-d07-stop-restart-2026-12-07.sanitized.log))*

- **Pre-Stop State**: Confirmed `daemonPid=6460`, `agentPid=11152` healthy (`uptimeMs=630189`, `consecutiveRapidExits=0`, zero error/in-flight task logs); `stop-agent.ps1` IPC `SHUTDOWN` enforces bounded drain of any in-flight tasks/mutations before releasing ownership.
- **Clean Stop (`stop-agent.ps1`)**:
  - Exited `0` (`[SUCCESS] Target daemon and worker exited with a clean IPC acknowledgement.`).
  - Logged `[DAEMON][STOP_COMPLETE] Worker PID 11152 exited (code=0, signal=null, reason=CLEAN_STOP, lockRetained=false)` at `2026-12-07T08:08:01.594Z`.
  - Scheduled Task `DevSpaceUltra_LocalAgent` returned to `Ready` (`LastTaskResult=0`); `0` remaining agent/daemon/watcher processes.
- **Lock, Ownership & Lifecycle Guard Release**:
  - Worker `.lock`, `.daemon.lock`, `.control.json`, and `.ipc` mailbox all cleanly released/removed.
  - Exclusive `FileShare.None` probe on `.lifecycle.guard` succeeded (`LIFECYCLE_GUARD_FILE_LOCK_RELEASED=true`) and `Local\DevSpaceUltra-Lifecycle-1d1b182c926da8d0d9d4759f8e89ebaa` mutex confirmed absent (`LIFECYCLE_GUARD_MUTEX_EXISTS=False`).
- **Clean Shutdown Evidence (`9d966232...health.json`)**:
  - Recorded `phase="STOPPED"`, `reason="OPERATOR_STOP"`, `exitCode=0`, `cleanShutdown.schemaVersion=2`, `verified=true`, `trigger="IPC_SHUTDOWN"`, `daemonPid=6460`, `daemonCreationFileTime="134411038133229751"`, `workerExitCode=0`, `lockReleased=true`, `stoppedAt="2026-12-07T08:08:01.605Z"`.
- **Restart (`start-agent.ps1`) & Multi-ACK Stability**:
  - Daemon logged `[DAEMON][CLEAN_START] Verified prior clean shutdown (v2, instance=834f57489ce644cccfb014bb5612fe66, reason=OPERATOR_STOP)` at `2026-12-07T08:10:06.343Z`.
  - Verified single process chain (`wscript.exe` `12652` -> `agent-daemon.js` `13780` -> `--lifecycle-guard` `4656`, `shutdown-watcher-arm64.exe` `11036`, `agent-cli.js` `17732`), single outbound TCP `:443` connection (`192.168.183.212:49984 -> 172.67.136.236:443`), and `3` distinct `HEARTBEAT_ACK` timestamps (`08:10:33Z`, `08:10:43Z`, `08:10:53Z`; `check-status.ps1` `GATEWAY_ACK_RECENT`, `uptimeMs=52343`, `consecutiveRapidExits=0`).
  - Workstation-1 remains **ONLINE** and ready for final remote MCP acceptance.

---

## 3. Workstation-2 (`win11-arm64-node2`) Upgrade Plan (Read-Only Preserved)

`Workstation-2` is not directly reachable from `Workstation-1`'s least-privilege host. Now that `Workstation-1` has passed migration on `139c5b90b319e9a3e048fd2c83e7b217375717e9`, `Workstation-2` should be upgraded on its host following the exact same principles while strictly preserving its read-only posture:

1. **Pre-Upgrade Audit (Workstation-2)**:
   - Verify current running `df8152f` Daemon/Worker via `ipc-control.js status --device-id win11-arm64-node2 --json`, check `DevSpaceUltra_LocalAgent`, and inspect `~/.devspace-ultra` for any Schema v1 files or active tasks.
   - Confirm `projects.json` on Workstation-2 retains strict read-only permissions (`read: true`, `write: false`, `test: false`, `build: false`, `hostExecution: false`) and `.env` retains `ALLOW_RAW_SHELL=false` and `AGENT_ID=win11-arm64-node2`.
2. **Graceful Stop & Private Backup (No Deletion / No Budget Clear)**:
   - Export `DevSpaceUltra_LocalAgent.xml`, `service-config.json`, and `version-info.json` to `C:\Users\testuser\AppData\Local\devspace-ultra-backups\pre-139c5b9-20261207\`.
   - Stop the running `df8152f` agent cleanly via `df8152f\vnext\scripts\windows\stop-agent.ps1` (exit `0`, clean lock release). If any Schema v1 residual files remain, audit and move (never delete) them into the ACL-protected backup directory via `ipc-private-acl.ps1`. Leave any `.session-recovery.json` untouched.
3. **Standalone Release & ARM64 Native Helper**:
   - Clone `devspace-ultra-139c5b9` detached at `139c5b90b319e9a3e048fd2c83e7b217375717e9`, run `npm install --ignore-scripts --no-audit --no-fund --no-save` and `npm run build` in `vnext/`, and verify `dist/` parity.
   - Run `provision-native-helper.ps1 -Arch arm64` and confirm `[PROVISION_OK]`.
4. **Scheduled Task Update & Preserved Read-Only Config**:
   - Write `service-config.json` pointing to `devspace-ultra-139c5b9\vnext` and `devspace-ultra-config`, verify with `service-config.js`, and run `register-agent-task.ps1 -ReplaceExisting`.
   - Retain `devspace-ultra-df8152f` for rollback; preserve original Device ID (`win11-arm64-node2`), `AGENT_TOKEN`, `.env`, ACLs, and read-only `projects.json`.
5. **Start, Session ACK & Read-Only MCP Acceptance**:
   - Run `start-agent.ps1` and `check-status.ps1` to confirm single valid session, Schema v2 lock/control records, native `shutdown-watcher-arm64.exe` (`--lifecycle-guard` + watcher), and `GATEWAY_ACK_RECENT`.
   - Verify all 8 read-only capabilities succeed and write/test/build/raw_shell/path-escape operations remain fail-closed (`LOCAL_PROJECT_WRITE_FORBIDDEN`, `LOCAL_PROJECT_PERMISSION_DENIED`, `RAW_SHELL_DENIED`, `LOCAL_PROJECT_PATH_ESCAPE`).
   - Commit sanitized Workstation-2 deployment evidence to GitHub (separate from PR #28).
