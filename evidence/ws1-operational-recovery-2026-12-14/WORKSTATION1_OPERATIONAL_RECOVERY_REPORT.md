# Workstation-1 — Production Agent Operational Recovery Report (2026-12-14)

- **Repository**: `h104651/devspace-ultra`
- **Workstation / Host**: `Workstation-1` (`TESTPC`, `win32/arm64`)
- **Device ID**: `win11-arm64-workstation`
- **Production Release SHA**: `139c5b90b319e9a3e048fd2c83e7b217375717e9`
- **Production Agent Path**: `C:\Users\testuser\AppData\Local\devspace-ultra-139c5b9\vnext`
- **Scheduled Task**: `DevSpaceUltra_LocalAgent`
- **Node.js Runtime**: `v22.24.0` (`arm64`, `C:\Program Files\nodejs\node.exe`, MSI InstallDate `20261214`, Authenticode `Valid` / `OpenJS Foundation`)
- **R3 Accepted Candidate (Audited Only, Not Modified/Deployed)**: `b7f676ce26374dfba64e978650f26926fa7b2d70`
- **Report Date**: `2026-12-14` (UTC+08:00)

---

## 1. Scope & Safety Guardrails

- Did **not** modify production code (`139c5b9`), R3 candidate (`b7f676ce26374dfba64e978650f26926fa7b2d70`), `main`, or PR #28.
- Did **not** deploy Cloudflare Worker, alter OAuth scopes, alter Gateway settings, or trigger CI.
- Did **not** reboot Windows, add auto-restart mechanisms, or change `OPERATOR_STOP` semantics.
- Obtained explicit operator authorization before starting the existing production Agent.
- All logs and JSON evidence are sanitized (zero tokens, `ipcSecret`, `recoveryNonce`, `recoveryTicket`, or `.env` secrets).

---

## 2. Operational Recovery Checklist

| Step | Verification Item | Status | Observed Evidence |
|---|---|---|---|
| **1** | Node.js MSI install & production runtime | **PASS** | `C:\Program Files\nodejs\node.exe` `v22.24.0` (`arm64`), MSI InstallDate `20261214`, Authenticode `Valid` (`OpenJS Foundation`), `msiexec` absent, `RebootRequired=False`, `RebootPending=False` |
| **2** | Production release remains `139c5b9` | **PASS** | `C:\Users\testuser\AppData\Local\devspace-ultra-139c5b9` at `139c5b90b319e9a3e048fd2c83e7b217375717e9`, working tree clean; `DevSpaceUltra_LocalAgent` points to `launch-daemon.vbs` |
| **3** | Backup Root, Control Dir & Lock Dir ACLs | **PASS** | `ipc-private-acl.ps1` exited `0` on Backup Root (`AreAccessRulesProtected=True`), Control Dir (`AreAccessRulesProtected=True`), and Lock Dir (`-AllowTrustedInherited`); only `SYSTEM`, `Administrators`, `TESTPC\testuser` FullControl |
| **4** | No residual Daemon, Worker, or Recovery Transaction | **PASS** | Zero running `agent-daemon.js`/`agent-cli.js`/`wscript.exe`/`shutdown-watcher`; no `.control.json`, `.daemon.lock`, `.recovery-journal.json`, `.recovery.lock`, or `.ipc` mailbox; prior `health.json` cleanly `STOPPED`/`OPERATOR_STOP` at `2026-12-14T05:10:00.797Z` |
| **5** | Official startup via `start-agent.ps1` & `DevSpaceUltra_LocalAgent` | **PASS** | `[RUNNING] Device: win11-arm64-workstation \| Daemon PID: 9948 \| Agent PID: 13040 \| Lock Owner Verified: True` (`[DAEMON][CLEAN_START]`) |
| **6** | Single Daemon, single Worker, Gateway registration & `HEARTBEAT_ACK` | **PASS** | Daemon PID `9948`, Worker PID `13040`, single TCP `:443` `192.168.183.212:51595->104.21.73.12:443`, `gatewayConnection.state=HEARTBEAT_ACK`, `monitorPhase=HEALTHY` |
| **7** | Continuous 10+ minute stability sampling (60s interval) | **PASS** | 12/12 samples (`09:54:12Z`–`10:06:55Z`, `uptimeMs=820913` at sample 11, `879680` at post-check); `ackAgeMs` 484–9076 ms; 0 `SESSION_FENCED`, 0 `FAIL_CLOSED`, 0 restarts, 0 ACL drift |
| **8** | Handoff for ChatGPT remote MCP acceptance | **READY** | Live session active (`instanceId=bed0365397e39a54230f238a72c7a13b`, Gateway `/health` HTTP `200 {"ok":true}`) |

---

## 3. 10+ Minute Stability Summary (12 Samples @ 60s)

- **Sampling Window**: `2026-12-14T09:54:12.819Z` (`sampleIndex=0`, `uptimeMs=61074`) through `2026-12-14T10:06:55.760Z` (`sampleIndex=11`, `uptimeMs=820913`).
- **Process Stability**: `daemonProcessCount=1` (PID `9948`), `workerProcessCount=1` (PID `13040`) across all 12 samples; `DevSpaceUltra_LocalAgent` remained `Running`.
- **Gateway & Heartbeat**: `gatewayState=HEARTBEAT_ACK`, `recentAck=true`, `ackAgeMs` between `484 ms` and `9076 ms`, `monitorPhase=HEALTHY` (`RECENT_GATEWAY_ACK`), single persistent TCP connection `192.168.183.212:51595->104.21.73.12:443`.
- **Anomalies / Fencing / Restarts / ACL Drift**: `consecutiveRapidExits=0`, `sessionFenced=0`, `failClosed=0`, `circuitBreaker=0`, `heartbeatTimeout=0`, `reconnecting=0`, `workerExited=0`. ACL snapshots at `sample_start` (`09:54:12Z`) and `sample_end` (`10:06:58Z`) matched identically with validator exit code `0`.

---

## 4. Operational SOP Addendum

- Before future Node Runtime updates on Workstation-1, gracefully stop the production Agent first (`Stop-Agent.bat` / `stop-agent.ps1`, recording `OPERATOR_STOP`).
- After the Node Runtime update completes, restart the Agent via `start-agent.ps1` / `DevSpaceUltra_LocalAgent` and verify single Daemon/Worker ownership and `HEARTBEAT_ACK`.
- Do not add auto-restart behavior on `OPERATOR_STOP`, so intentional operator stops are never misclassified as failures.

---

## 5. Evidence Files

- [ws1-operational-recovery-agent-daemon-2026-12-14.sanitized.log](../raw-logs/ws1-operational-recovery-agent-daemon-2026-12-14.sanitized.log)
- [ws1-operational-recovery-stability-10m-2026-12-14.json](../raw-logs/ws1-operational-recovery-stability-10m-2026-12-14.json)
- [ws1-operational-recovery-acl-check-2026-12-14.json](../raw-logs/ws1-operational-recovery-acl-check-2026-12-14.json)
- [ws1-operational-recovery-preflight-and-status-2026-12-14.json](../raw-logs/ws1-operational-recovery-preflight-and-status-2026-12-14.json)
- [MANIFEST.sha256](./MANIFEST.sha256)
- [SHA256SUMS.json](./SHA256SUMS.json)
