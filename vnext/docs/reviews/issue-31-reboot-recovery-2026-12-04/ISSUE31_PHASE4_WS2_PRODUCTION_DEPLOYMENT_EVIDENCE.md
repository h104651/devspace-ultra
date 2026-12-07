# Issue #31 — Phase 4 Workstation-2 Production Deployment Evidence

- **Repository**: `h104651/devspace-ultra`
- **Target `main` Commit SHA**: `139c5b90b319e9a3e048fd2c83e7b217375717e9` (PR #32 merged)
- **Active Production Release After D08 Rollback**: `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`
- **Execution Host**: `Workstation-2` (`TESTPC`)
- **Device ID**: `win11-arm64-node2`
- **Cloudflare Gateway**: `https://devspace-ultra-gateway.abdul-hsu.workers.dev` (untouched; `GET /health` -> `200 {"ok":true}`)
- **Evidence Branch**: `evidence/issue31-production-ws2`
- **Deployment Outcome**: **BLOCKED at D06 (`IPC_ACL_INVALID` Fail-Closed Gate) -> Verified D08 Rollback to `df8152f` (`ONLINE`)**

---

## 1. D01–D09 Stage Summary

| Stage | Status | Outcome Summary |
|---|---|---|
| **D01** Host ID & Inventory | **PASS** | Identified `Workstation-2` (`TESTPC`, `win11-arm64-node2`, read-only), `df8152f` running cleanly, Gateway `/health` `ok:true`. |
| **D02** Immutable Release (`139c5b9`) | **PASS** | Cloned `C:\Users\testuser\AppData\Local\devspace-ultra-139c5b9`, `HEAD == 139c5b90b319e9a3e048fd2c83e7b217375717e9`, `npm install --ignore-scripts --no-audit --no-fund`, `npm run build`, `git diff --ignore-cr-at-eol --stat` empty after restoring `package-lock.json`. |
| **D03** Native ARM64 Helper | **PASS** | Built & verified `shutdown-watcher-arm64.exe`, `sourceSha256` exact match, `VerifyOnly` PASS, live FILETIME probe PASS, OS Lifecycle Guard acquire/release PASS. |
| **D04** Legacy Agent Stop (`df8152f`) | **PASS** | Graceful IPC shutdown (`stop-agent.ps1`, exit `0`, `CLEAN_STOP`, `lockRetained=false`), `health.json` preserved (`OPERATOR_STOP`), pre-switch task backup saved. |
| **D05** Scheduled Task Migration | **PASS** | Migrated `DevSpaceUltra_LocalAgent` via `register-agent-task.ps1 -ReplaceExisting` preserving `testuser`, `Interactive`, `Limited`, `PT10S`, `IgnoreNew`, `RestartCount=3/PT1M`. |
| **D06** `139c5b9` Start & Acceptance | **FAIL (Fail-Closed)** | `agent-daemon.js` aborted cleanly (`exit 0`) with `[DAEMON][FAIL_CLOSED] IPC_ACL_INVALID: private control or lock directory not verified.` because `C:\Users\testuser\.devspace-ultra\agent-locks` inherits `TESTPC\CodexSandboxUsers:(RX)` from `C:\Users\testuser\.devspace-ultra`. MCP smoke test not run. |
| **D07** `139c5b9` Stop & Restart | **SKIPPED** | Blocked by D06 Fail-Closed halt. |
| **D08** Failure Handling & Rollback | **PASS** | Confirmed zero `139c5b9` recovery journal or ownership records written; restored `DevSpaceUltra_LocalAgent` (`XML_EXACT_MATCH=True`) to `df8152f`, started cleanly, verified `GATEWAY_ACK_RECENT`. |
| **D09** GitHub Evidence Branch | **PASS** | Published this sanitized evidence document to `evidence/issue31-production-ws2` without modifying `main` or source code. |

---

## 2. D01 — Host Environment & Pre-Deployment Inventory

- **OS**: `Microsoft Windows 11 Pro 10.0.28000` (Build `28000`), `ARM 64-bit Processor` (`Arm64` / `Arm64`)
- **Node.js**: `v24.18.0` (`process.arch = arm64`)
- **Prior Official Release**: `C:\Users\testuser\AppData\Local\devspace-ultra-df8152f\vnext` (`df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`)
- **Official Directories (Unchanged)**:
  - Config: `C:\Users\testuser\AppData\Local\devspace-ultra-config`
  - Control: `C:\Users\testuser\.devspace-ultra\agent-control`
  - Lock: `C:\Users\testuser\.devspace-ultra\agent-locks`
  - Log: `C:\Users\testuser\AppData\Local\devspace-ultra-config\logs`
  - Backup: `C:\Users\testuser\AppData\Local\devspace-ultra-backups`
- **Boot Identity & Fast Startup**:
  - `HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power\HiberbootEnabled = 1`
  - `windows-boot-identity.js` (`probeWindowsBootIdentity()`):
    - `kernelBootRecordId`: `16980` (`Microsoft-Windows-Kernel-General` Event `12`)
    - `kernelStartTimeUtc`: `2026-11-18T08:08:54.7762188Z`
    - `kernelBootMode`: `0`, `kernelBootTypeRecordId`: `16993`, `kernelBootType`: `0`
    - `eventLogStartRecordId`: `16984` (`EventLog` Event `6005`)
    - `prefetchBootId`: `16`
    - `bootEpochFingerprint`: `57d47bba1dc8e2f65519c0a3917ec13348c91d957bc9f5d58a694d5ac6356ea5`
- **Session Recovery Budget**: `.recovery-budget.json` absent; `consecutiveRapidExits = 0`, `lastExitClassification = null`.
- **Gateway Health & Consistency**:
  - `GET https://devspace-ultra-gateway.abdul-hsu.workers.dev/health` -> `200 {"ok":true}`
  - `.env` (`526` bytes, `2026-11-25 17:39:15`): `GATEWAY_URL=wss://devspace-ultra-gateway.abdul-hsu.workers.dev/ws/agent`, `AGENT_ID=win11-arm64-node2`, `AGENT_NAME=Workstation-2`, `ALLOW_RAW_SHELL=false`, `AGENT_TOKEN` length `331` (matches `C:\Users\testuser\DevSpace\agent-config\.env`; raw token redacted).
  - `projects.json` (`2181` bytes, `2026-11-27 12:01:25`): 3 strictly read-only projects (`mcp-newpc-smoke`, `sandbox`, `astor-tuneup-nextgen`; all `read: true`, `write: false`, `test: false`, `build: false`, `hostExecution: false`).
  - Note: By least-privilege design, `Workstation-2` holds only `AGENT_TOKEN` (no `CLIENT_TOKEN`, `ADMIN_SECRET`, or authenticated Wrangler session), so DO SQLite session/task rows were not queried directly from this host; local daemon logs and `ipc-control.js status` showed `0` active/queued tasks and `0` mutations.

---

## 3. Process & CreationFileTimeUtc Timeline

| Phase | Role | PID | Parent PID | CreationFileTimeUtc | Release |
|---|---|---|---|---|---|
| Pre-Upgrade (`df8152f`) | Launcher (`wscript.exe`) | `47380` | `2884` | `134407443969330492` | `devspace-ultra-df8152f` |
| Pre-Upgrade (`df8152f`) | Daemon (`agent-daemon.js`) | `49664` | `47380` | `134407443970579661` | `devspace-ultra-df8152f` |
| Pre-Upgrade (`df8152f`) | Worker (`agent-cli.js`) | `39340` | `49664` | `134407443980849078` | `devspace-ultra-df8152f` |
| Post-D04 Stop | — | `0` | — | — | Stopped cleanly (`CLEAN_STOP`) |
| Post-D06 Start (`139c5b9`) | Daemon (`agent-daemon.js`) | Exited `0` | — | — | `139c5b9` failed closed (`IPC_ACL_INVALID`) before spawning worker |
| Post-D08 Rollback (`df8152f`) | Launcher (`wscript.exe`) | `48664` | `2884` | `134411044392387124` | `devspace-ultra-df8152f` |
| Post-D08 Rollback (`df8152f`) | Daemon (`agent-daemon.js`) | `31596` | `48664` | `134411044393285510` | `devspace-ultra-df8152f` |
| Post-D08 Rollback (`df8152f`) | Worker (`agent-cli.js`) | `54012` | `31596` | `134411044403588337` | `devspace-ultra-df8152f` |

---

## 4. D02 & D03 — Release Build & ARM64 Helper Verification

- **Release Directory**: `C:\Users\testuser\AppData\Local\devspace-ultra-139c5b9`
  - `git rev-parse HEAD`: `139c5b90b319e9a3e048fd2c83e7b217375717e9`
  - `npm install --ignore-scripts --no-audit --no-fund` + `npm run build` (`tsc`) succeeded (`exit 0`).
  - Tracked `dist/` check (`git diff --exit-code -- dist/local-agent/client.js dist/cli/agent-cli.js dist/cloudflare/gateway-durable-object.js dist/gateway/recovery-authority.js dist/gateway/connection-manager.js dist/gateway/server.js dist/gateway/connection-health-policy.js dist/types/gateway.js`): `EXIT=0`.
  - Restored `vnext/package-lock.json`; `git diff --ignore-cr-at-eol --stat` empty.
- **Native ARM64 Helper (`vnext/dist/windows/shutdown-watcher-arm64.exe`)**:
  - Source `shutdown-watcher.cs` SHA-256: `6091087304a67cee615cb8f9f9096584cc7edceea1e5d839830f283073d000d4` (exact match)
  - Final Manifest (`shutdown-watcher-arm64.manifest.json`, rebuilt during `register-agent-task.ps1` invocation of `provision-native-helper.ps1`):
    - `arch`: `arm64`
    - `binarySha256`: `2227fdc6a5cb397d9b35bf54b6221e1b204260135410ada382cc28024fc1b97e`
    - `sourceSha256`: `6091087304a67cee615cb8f9f9096584cc7edceea1e5d839830f283073d000d4`
    - `commit`: `139c5b90b319e9a3e048fd2c83e7b217375717e9`
    - `compiler`: `C:\Windows\Microsoft.NET\FrameworkArm64\v4.0.30319\csc.exe`
    - `builtAt`: `2026-12-07T08:04:55.1930773Z`
  - `provision-native-helper.ps1 -Arch arm64 -VerifyOnly`: **PASS**
  - Live FILETIME Probe (`shutdown-watcher-arm64.exe --probe-creation-filetime`): **PASS** (`pid=55480, filetime=134411042938076600`)
  - OS Lifecycle Guard (`acquireOsLifecycleGuard` / `release()` in isolated scratch dir): **PASS** (`ok: true`, `pid: 54552`, `mutexName: Local\DevSpaceUltra-Lifecycle-8be9725fc7ff4ca3b555cf2ba177c272`, `GUARD_RELEASED: true`).

---

## 5. D04 — Legacy Agent (`df8152f`) Stop & Legacy Lock Audit

- Prior `df8152f` instance (`Daemon 49664`, `Worker 39340`, `instanceId=c0b4f0f8aeac901ba6f0f5f877381bf5`) was online with `HEARTBEAT_ACK` (`2026-12-07T08:01:56.715Z`).
- Backup created at `C:\Users\testuser\AppData\Local\devspace-ultra-backups\pre-139c5b9-20261207\`:
  - `DevSpaceUltra_LocalAgent.xml`
  - `service-config-df8152f.json`
  - `version-info.json`
- Executed `devspace-ultra-df8152f\vnext\scripts\windows\stop-agent.ps1` -> `STOP_EXIT=0`.
  - Log confirmed `Agent worker PID 39340 exited (code=0, signal=null, reason=CLEAN_STOP, lived=359882s)`, `lockRetained=false`.
  - `.lock`, `.daemon.lock`, `.control.json`, and `.ipc` mailbox cleaned by daemon; `.health.json` preserved (`phase: "STOPPED", reason: "OPERATOR_STOP", recordedAt: "2026-12-07T08:04:40.469Z"`).
  - No unreconciled residuals; no manual lock cleanup required.

---

## 6. D05 & D06 — Scheduled Task Switch & Fail-Closed ACL Block

- **Scheduled Task Switch**:
  - `register-agent-task.ps1 -ReplaceExisting` updated `\DevSpaceUltra_LocalAgent` to `C:\Users\testuser\AppData\Local\devspace-ultra-139c5b9\vnext\scripts\windows\launch-daemon.vbs` while preserving `UserId=TESTPC\testuser`, `LogonType=Interactive`, `RunLevel=Limited`, `Delay=PT10S`, `MultipleInstances=IgnoreNew`, `RestartCount=3`, `RestartInterval=PT1M`.
  - Only 1 `DevSpace*` scheduled task existed (`Count = 1`).
- **D06 Fail-Closed Block (`IPC_ACL_INVALID`)**:
  - Launching `139c5b9` via `start-agent.ps1` failed with `Target worker did not reach verified running state` (`START_EXIT=1`).
  - Daemon log recorded:
    ```text
    [2026-12-07T08:05:10.576Z] [DAEMON][FAIL_CLOSED] IPC_ACL_INVALID: private control or lock directory not verified.
    ```
  - Diagnostic check of `ipc-private-acl.ps1`:
    - `C:\Users\testuser\.devspace-ultra\agent-control` (`Owner: TESTPC\testuser`, `AreAccessRulesProtected: True`, ACEs: `SYSTEM`, `Administrators`, `testuser` `FullControl`): **PASS (`exit 0`)**.
    - `C:\Users\testuser\.devspace-ultra\agent-locks -AllowTrustedInherited`: **FAIL (`exit 1`)** — `IPC ACL validation failed: Untrusted IPC DACL entry.`
  - Root Cause (`Get-Acl` / `icacls`):
    - `C:\Users\testuser\.devspace-ultra` has `Owner: BUILTIN\Administrators`, `AreAccessRulesProtected: False`, and explicit non-inherited ACE `TESTPC\CodexSandboxUsers: ReadAndExecute, Synchronize (ContainerInherit, ObjectInherit)`.
    - `C:\Users\testuser\.devspace-ultra\agent-locks` has `Owner: BUILTIN\Administrators`, `AreAccessRulesProtected: False`, and therefore inherits `TESTPC\CodexSandboxUsers:(I)(OI)(CI)(RX)`.
    - Unlike `df8152f` (which only validated `agent-control`), `139c5b9` validates `agent-locks` via `assertSafeLockDirectory(lockDir)` -> `ipc-private-acl.ps1 -AllowTrustedInherited` and correctly rejects non-trusted ACEs (`TESTPC\CodexSandboxUsers`).
  - Per D08 ("ACL 驗證失敗... 不得強行通過"), Section 12 ("不放寬 ACL"), and `WINDOWS_SERVICE_SOP.md` ("Existing unsafe control directories must be reviewed and moved aside by the operator; do not loosen the ACL"), no host ACLs were modified.

---

## 7. D08 — Verified Host-Level Rollback & Final State

- **Pre-Rollback Safety Verification**:
  - Confirmed `C:\Users\testuser\.devspace-ultra` contained zero `139c5b9` `.recovery-journal.json`, `.daemon.lock`, `.control.json`, or `.lock` files (only `8b33571e...health.json` `OPERATOR_STOP`).
  - Confirmed `.env`, `projects.json`, and `service-config.json` in `df8152f` were unmodified.
  - Cloudflare Gateway was not modified.
- **Rollback Execution**:
  - Re-registered `DevSpaceUltra_LocalAgent` via `devspace-ultra-df8152f\vnext\scripts\windows\register-agent-task.ps1 -ReplaceExisting`.
  - Verified exported Task XML exactly matches `pre-139c5b9-20261207\DevSpaceUltra_LocalAgent.xml` (`XML_EXACT_MATCH=True`).
  - Started via `devspace-ultra-df8152f\vnext\scripts\windows\start-agent.ps1` (`Daemon PID 31596`, `Agent PID 54012`, `Lock Owner Verified: True`).
- **Final Verification (`df8152f` ONLINE)**:
  - `check-status.ps1`: `[TASK] DevSpaceUltra_LocalAgent : Running`, `[LOCAL_RUNNING] Device: win11-arm64-node2 | Name: Workstation-2 | Daemon: 31596 | Agent: 54012 | Lock owner: 54012`
  - Heartbeat ACKs observed:
    - `2026-12-07T08:07:31.445Z` (`ageMs: 59`, `HEARTBEAT_ACK`)
    - `2026-12-07T08:07:41.471Z` (`Age: 734 ms`, `[GATEWAY_ACK_RECENT]`, `CHECK_EXIT=0`)
    - `2026-12-07T08:09:08.138Z` (`Age: 3164 ms`, `[GATEWAY_ACK_RECENT]`, `CHECK_EXIT=0`)
  - Outbound TCP `:443`: `192.168.183.243:55943 -> 104.21.73.12:443 (Established)`
  - `consecutiveRapidExits = 0`, `lastExitClassification = null`, `instanceId = 2571917f82ef31caaa76a4522b46351f`.
  - `devspace-ultra-139c5b9` remains staged on disk (not active in Task Scheduler) for operator inspection and retry after ACL remediation.

---

## 8. Remaining Issues & Required Operator Action

1. **Blocked `139c5b9` Upgrade on `Workstation-2` (`win11-arm64-node2`)**:
   - `139c5b9` cannot start until `C:\Users\testuser\.devspace-ultra\agent-locks` passes `ipc-private-acl.ps1 -AllowTrustedInherited`.
   - **Operator Action Required**: Review why `TESTPC\CodexSandboxUsers:(OI)(CI)(RX)` is present on `C:\Users\testuser\.devspace-ultra` (and inherited by `agent-locks`, with `Owner=BUILTIN\Administrators`). Once verified safe to isolate (and after gracefully stopping `df8152f`), move aside/recreate `C:\Users\testuser\.devspace-ultra\agent-locks` (or remove `CodexSandboxUsers` inheritance and set protected DACL `SYSTEM`/`Administrators`/`TESTPC\testuser` matching `agent-control`), then re-run D05–D07 for `devspace-ultra-139c5b9`.
2. **D06 MCP Smoke Test & D07 Stop/Restart on `139c5b9`**: Pending until the above host ACL blocker is resolved by the operator.
