# DevSpace Ultra vNext — Windows Agent Permanent Service SOP

## 1. Architecture Overview

The standardized Windows Local Agent service uses native Windows and Node.js primitives with **zero external service wrappers (no NSSM/WinSW)** and **zero hardcoded usernames or installation paths**:

```text
Windows Task Scheduler (DevSpaceUltra_LocalAgent, LogonTrigger +10s, Interactive, Limited)
  └─ wscript.exe scripts\windows\launch-daemon.vbs (windowless, propagates exit code)
       └─ node.exe scripts\windows\agent-daemon.js (supervisor, log rotation, authenticated IPC)
            └─ node.exe dist\cli\agent-cli.js (outbound WebSocket worker + exclusive device lock)
```

### Key Guarantees
1. **Release & Config Directory Separation**: Code lives in an immutable release directory (`DEVSPACE_RELEASE_DIR`); `.env`, `projects.json`, and `logs\` can live in an independent configuration directory (`DEVSPACE_CONFIG_DIR`).
2. **Least-Privilege Child Environment**: `agent-daemon.js` constructs a strict allowlist environment for `agent-cli.js` (essential Windows runtime vars + Agent config keys). Administrative and cloud credentials (`ADMIN_SECRET`, `MASTER_SECRET`, `CLIENT_TOKEN`, `CLOUDFLARE_API_TOKEN`, `KAGGLE_KEY`, etc.) are stripped from both daemon child env and worker `process.env`.
3. **Authenticated Local IPC Shutdown**:
   - Each daemon generates a per-launch random `ipcSecret` stored in a protected control directory in `%USERPROFILE%\.devspace-ultra\agent-control\<sha256(deviceId)>.control.json`.
   - On Windows, the supervisor uses a local filesystem mailbox instead of a named pipe; an explicit protected Windows DACL permits the current user SID, SYSTEM and Administrators only. Unsafe existing ACLs, reparse points and unreconciled owner records fail closed; no automatic permission repair or owner takeover. On Unix, a private Unix socket is retained.
   - `ipc-control.js` / `stop-agent.ps1` only accepts `STATUS` and `SHUTDOWN` actions authenticated with `crypto.timingSafeEqual` and matching `deviceId`. Arbitrary command execution is rejected (`FORBIDDEN_ACTION`).
   - On `SHUTDOWN`, the daemon immediately disables auto-restart, instructs `agent-cli.js` over private parent-child Node IPC to stop polling, drain active tasks within `timeoutMs`, close WebSocket (`1000`), and release `.lock` only when idle.
4. **Fail-Closed Exit Codes & Task Scheduler Coordination**:
   - `0` (`CLEAN_STOP`), `10` (`CONFIG_ERROR`), `11` (`LOCK_CONFLICT`), `12` (`POLICY_REJECTED`), `13` (`SHUTDOWN_TIMEOUT_LOCK_RETAINED`) are non-retryable.
   - `agent-daemon.js` halts auto-restart on non-retryable exit codes or after a bounded lifetime restart budget (`maxRapidRestarts = 5`) and exits `0`, preventing Windows Task Scheduler `RestartOnFailure` from looping past fail-closed guards.
   - Residual `.lock` files are **never** automatically deleted.
5. **Log Rotation & Redaction**:
   - Writes to `<logDir>\agent-daemon.log`, rotating at `10 MB` (`maxLogFiles = 5`, keeping `.1`..`.5`), with automatic secret/token redaction.
6. **Optional Display Name**:
   - Set `AGENT_NAME=<Display Name>` in `.env` (or `--name`) to customize display name without modifying `AGENT_ID`. Defaults to `Local-Agent-<hostname>`.

---

## 2. Standard Directory Layout (Workstation 1 & Node2)

- **Release Directory** (`<ReleaseDir>`):
  - `%LOCALAPPDATA%\devspace-ultra-<commit-sha>` (clean Git checkout of target `main` SHA, built via `npm ci --ignore-scripts --no-audit --no-fund`)
- **Config Directory** (`<ConfigDir>`, kept out of Git):
  - Contains `.env`, `projects.json`, and `logs\`
  - Minimal `.env` template:
    ```env
    GATEWAY_URL=wss://devspace-ultra-gateway.abdul-hsu.workers.dev/ws/agent
    AGENT_ID=<device-id>
    AGENT_NAME=<optional-display-name>
    AGENT_TOKEN=<device-token>
    LOCAL_PROJECTS_CONFIG=projects.json
    ALLOW_RAW_SHELL=false
    ```
- **Launcher Configuration** (`<ReleaseDir>\vnext\scripts\windows\service-config.json`, gitignored):
  ```json
  {
    "releaseDir": "C:\\Users\\<user>\\AppData\\Local\\devspace-ultra-<sha>\\vnext",
    "configDir": "C:\\Users\\<user>\\AppData\\Local\\devspace-ultra-config",
    "logDir": "C:\\Users\\<user>\\AppData\\Local\\devspace-ultra-config\\logs",
    "maxLogBytes": 10485760,
    "maxLogFiles": 5,
    "maxRapidRestarts": 5,
    "shutdownTimeoutMs": 10000
  }
  ```

---

## 3. Workstation Deployment SOP

### Workstation 1 (`win11-arm64-workstation`)
1. Deploy clean release directory at target `main` SHA (`npm ci --ignore-scripts --no-audit --no-fund`).
2. Place `win11-arm64-workstation` `.env` (without `ADMIN_SECRET` / `MASTER_SECRET` / `CLIENT_TOKEN`, `ALLOW_RAW_SHELL=false`) and 6-project `projects.json` in Config Directory.
3. Configure `service-config.json` in `vnext\scripts\windows\`.
4. Register scheduled task (if replacing the old task, first verify it is stopped, exported and owned by the current user; use explicit `-ReplaceExisting` only for that audited migration):
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "<ReleaseDir>\vnext\scripts\windows\register-agent-task.ps1"
   ```
5. Start and verify:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "<ReleaseDir>\vnext\scripts\windows\start-agent.ps1"
   powershell -NoProfile -ExecutionPolicy Bypass -File "<ReleaseDir>\vnext\scripts\windows\check-status.ps1"
   ```

### Workstation 2 (`win11-arm64-node2`, Read-Only)
1. Deploy clean release directory at same target `main` SHA (`npm ci --ignore-scripts --no-audit --no-fund`).
2. Place `win11-arm64-node2` `.env` (read-only Device Token, `AGENT_ID=win11-arm64-node2`, optional `AGENT_NAME=Win11-ARM64-Node2`, `ALLOW_RAW_SHELL=false`) and 2-project `projects.json` (`read: true`, `write: false`, `test: false`, `build: false`, `hostExecution: false`) in Node2 Config Directory.
3. Configure `service-config.json` in `vnext\scripts\windows\` pointing to Node2 `releaseDir` and `configDir`.
4. Register scheduled task and start:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File "<ReleaseDir>\vnext\scripts\windows\register-agent-task.ps1"
   powershell -NoProfile -ExecutionPolicy Bypass -File "<ReleaseDir>\vnext\scripts\windows\start-agent.ps1"
   powershell -NoProfile -ExecutionPolicy Bypass -File "<ReleaseDir>\vnext\scripts\windows\check-status.ps1"
   ```

---

## 4. Operations, Graceful Stop & Safe Rollback

Windows ACL validation explicitly uses the Windows PowerShell 5.1 system module directory even when launched from PowerShell 7. The ACL policy is unchanged: an unsafe parent or inherited control directory is rejected. Windows service integration fixtures use a newly protected directory under the user profile rather than weakening the production rule for AppContainer-enabled Temp directories. An independently installed launcher resolves its dotenv parser from the selected release.

All management scripts resolve the same `service-config.json` relative to the launcher. Explicit DeviceId/ConfigDir/ReleaseDir arguments are consistency checks, not alternate launch paths. A task pointing to another launcher is refused. Do not use the old wildcard force-stop scripts.

### Graceful Stop
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<ReleaseDir>\vnext\scripts\windows\stop-agent.ps1"
```
- Uses authenticated IPC (`ipc-control.js shutdown`) to drain tasks, close WebSocket (`1000`), release `.lock`, and stop the daemon cleanly.
- The stop script refuses wildcard process termination, and does not stop an unverified scheduled task. ForceOnTimeout is intentionally fail-closed pending independently verified target-specific recovery.
- If `stop-agent.ps1` reports exit code `13` (`AUDIT_REQUIRED`) or timeout with retained `.lock`:
  1. Verify via `check-status.ps1` / `Get-CimInstance Win32_Process` that `agent-cli.js` and child processes have fully exited.
  2. Reconcile any uncertain tasks on the Gateway before manually removing `%USERPROFILE%\.devspace-ultra\agent-locks\<hash>.lock`.

If the supervisor is force-killed, both the worker lock and daemon owner/control records may remain. Reconcile the exact instance, child processes and uncertain tasks before moving only its records to a private audit backup. Never copy a control credential into a report. Existing unsafe control directories must be reviewed and moved aside by the operator; do not loosen the ACL.

### Safe Rollback
1. Run `stop-agent.ps1` and verify zero residual processes and released lock.
2. Update `service-config.json` (`releaseDir`) back to the previous clean release directory (keeping `configDir` intact).
3. Run `start-agent.ps1` and verify via `check-status.ps1` that PID, Lock ownership, and WebSocket connectivity are healthy.


## 5. Issue #29: verified connection health and opt-in monitor

Use only the launcher from the exact deployed release (or a separately installed launcher whose service-config points to that release). Legacy Desktop/root status scripts outside the vNext release are not authoritative. Export the existing scheduled task and record the real action/working directory before migration; never remove an unknown task or automatically delete locks. A successful start confirms local ownership, not gateway registration. Retry the read-only check-status.ps1 until a recent authenticated heartbeat ACK is shown; allow normal startup/cooldown. Nonzero status is diagnostic, not permission to restart.

The optional health monitor is a separate current-user, limited-privilege scheduled task. It samples once per minute and records local alert status after five minutes of observed continuous degradation, or immediately for a known terminal stop. It never starts, stops, or repairs the agent. A clean operator stop with no daemon owner is not an alert. Before installing, validate the exact launcher and confirm its control directory ACL. Install only with explicit approval:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<ApprovedLauncherDir>\\register-health-monitor-task.ps1" -ConfirmInstall
```

Read the exact task's LastTaskResult (0 healthy/pending/expected stop, 1 alert, 2 monitor error) and the private per-device .monitor-health.json file. A local record or scheduler result is not push/email delivery, and a powered-off PC cannot notify remotely. The monitor cannot establish a new startup attempt that failed before ownership solely from an old clean-stop marker; inspect the exact service task run result in that case. Remote alert delivery requires a separately approved receiver. Export/verify the monitor task before migration; it must point to the same approved launcher as the service. No automatic replacement of an existing monitor task.

### Isolated native acceptance (before production authorization)

Use a clean candidate checkout with no production .env, no production control/config directories, no real device IDs or tokens, and no production network endpoint. Run from the candidate vnext directory on Windows ARM64 with native Node (confirm process.arch is arm64):

```powershell
node -p "process.platform + '/' + process.arch + ' ' + process.version"
npm install --ignore-scripts --no-audit --no-fund
npm run build
git diff --exit-code -- dist/local-agent/client.js dist/cli/agent-cli.js dist/cloudflare/gateway-durable-object.js
npx --no-install ts-node tests/run-issue29-windows-tests.ts
```

Record exact SHA, OS and Node architecture, test results, absence of residual fixture processes/locks, and whether the approved monitor registration trigger works in a separately isolated current-user fixture. Hosted Windows CI is not physical ARM64 acceptance. Validate accelerated fault injection separately from real seven-day soak; do not claim the latter from clock simulation. Before production change, inventory in-flight tasks and reconcile uncertain mutations; capture actual Gateway version and verified rollback target without printing secrets. Upgrade Gateway first, then one Agent canary, then remaining Agent only after healthy ACKs and safety checks. Roll back the exact reviewed release only after task drain and identity validation. Never clear recovery budgets, revoke tokens, or loosen ACLs merely to make a rollout pass. No production change is authorized by this document.
