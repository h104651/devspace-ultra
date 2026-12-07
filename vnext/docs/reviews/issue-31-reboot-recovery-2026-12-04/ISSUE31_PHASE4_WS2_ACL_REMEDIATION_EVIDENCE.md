# Issue #31 — Workstation-2 ACL Remediation & Production Deployment Evidence

- **Repository**: `h104651/devspace-ultra`
- **Target `main` Commit SHA**: `139c5b90b319e9a3e048fd2c83e7b217375717e9` (PR #32 merged)
- **Prior / Rollback Release SHA**: `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf` (`C:\Users\testuser\AppData\Local\devspace-ultra-df8152f`)
- **Execution Host**: `Workstation-2` (`TESTPC`, `Microsoft Windows 11 Pro 10.0.28000`, `Arm64`, Node `v24.18.0` `arm64`)
- **Device ID**: `win11-arm64-node2`
- **Cloudflare Gateway**: `https://devspace-ultra-gateway.abdul-hsu.workers.dev` (Version `5818b4d4-0df6-420a-83e7-7013b8137eb3`, untouched)
- **Evidence Branch**: `evidence/issue31-production-ws2`
- **Overall Verdict**: **PASS — `139c5b9` ONLINE on `Workstation-2` (`win11-arm64-node2`)**

---

## 1. R01–R07 Stage Summary

| Stage | Status | Outcome Summary |
|---|---|---|
| **R01** Pre-Remediation Inventory | **PASS** | Confirmed `df8152f` online (`Daemon 31596`, `Agent 54012`, `HEARTBEAT_ACK`), 0 active/mutation tasks, recorded `agent-locks`, `.devspace-ultra`, `agent-control` ACL/SDDL & `ReparsePoint=False`. |
| **R02** Graceful Stop of `df8152f` | **PASS** | `stop-agent.ps1` exit `0`, `CLEAN_STOP`, `lockRetained=false`, lock file released, `health.json` (`OPERATOR_STOP`) preserved, zero residual processes. |
| **R03** Secure Archive & Private `agent-locks` Creation | **PASS** | Archived empty legacy `agent-locks` to protected `acl-remediation-20261207`; created new `agent-locks` via official PS 5.1 `ipc-private-acl.ps1 -Create` & verified strict/inherited checks (`exit 0`). |
| **R04** Remediation Scope Verification | **PASS** | Confirmed `.devspace-ultra`, `agent-control`, `CodexSandboxUsers`, `.env` (`SHA-256`), `projects.json` (`SHA-256`), and Recovery Budget are 100% unchanged. |
| **R05** Retry D05–D06 on `139c5b9` | **PASS** | `VerifyOnly` PASS, Scheduled Task migrated, `139c5b9` started without `IPC_ACL_INVALID`, Schema v2 Ownership/Lock/Lifecycle Guard/Shutdown Watcher active, 3 Heartbeat ACKs + local read-only/negative tests PASS. |
| **R06** Retry D07 Clean Stop & Restart | **PASS** | `139c5b9` `stop-agent.ps1` exit `0` (`cleanShutdown.verified=true`, `lockReleased=true`), restarted cleanly (`CLEAN_START`, `Daemon 54916`, `Agent 46060`), 3 consecutive Heartbeat ACKs verified. |
| **R07** Evidence Publication | **PASS** | Published this sanitized remediation & deployment evidence to `evidence/issue31-production-ws2`. |

---

## 2. R01–R04 — ACL Remediation Before & After Comparison

### 2.1 `C:\Users\testuser\.devspace-ultra\agent-locks` (Remediated Scope)

| Property | Before Remediation (`df8152f` era) | After Remediation (`139c5b9` official `ipc-private-acl.ps1`) |
|---|---|---|
| **Owner** | `BUILTIN\Administrators` | `TESTPC\testuser` |
| **AreAccessRulesProtected** | `False` (inherited from `.devspace-ultra`) | `True` (inheritance protected) |
| **ReparsePoint** | `False` | `False` |
| **SDDL** | `O:BAG:S-1-5-21-2698635606-195122065-1297062025-513D:AI(A;OICIID;0x1200a9;;;S-1-5-21-2698635606-195122065-1297062025-1002)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;S-1-5-21-2698635606-195122065-1297062025-1000)` | `O:S-1-5-21-2698635606-195122065-1297062025-1000G:S-1-5-21-2698635606-195122065-1297062025-513D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;S-1-5-21-2698635606-195122065-1297062025-1000)` |
| **DACL ACEs** | `TESTPC\CodexSandboxUsers` (`ReadAndExecute, Synchronize`, Inherited), `SYSTEM` (`FullControl`, Inherited), `Administrators` (`FullControl`, Inherited), `testuser` (`FullControl`, Inherited) | `NT AUTHORITY\SYSTEM` (`FullControl`, Non-Inherited), `BUILTIN\Administrators` (`FullControl`, Non-Inherited), `TESTPC\testuser` (`FullControl`, Non-Inherited) |

### 2.2 Original Directory Safe Archival Evidence

- **Protected Audit Backup Directory**: `C:\Users\testuser\AppData\Local\devspace-ultra-backups\acl-remediation-20261207`
  - Created with official `ipc-private-acl.ps1 -Kind Directory -Create` (`Owner: TESTPC\testuser`, `Protected: True`, SDDL identical to `agent-control`).
- **Pre-Archive Audit Receipt**: `C:\Users\testuser\AppData\Local\devspace-ultra-backups\acl-remediation-20261207\agent-locks-pre-archive-audit.json`
  - Verified `0` files inside `agent-locks` after R02 `CLEAN_STOP`.
- **Archived Directory**: `C:\Users\testuser\AppData\Local\devspace-ultra-backups\acl-remediation-20261207\agent-locks-legacy-acl`

### 2.3 Official PowerShell 5.1 ACL Script Execution Results

Executed via `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -File C:\Users\testuser\AppData\Local\devspace-ultra-139c5b9\vnext\scripts\windows\ipc-private-acl.ps1`:

1. `-LiteralPath C:\Users\testuser\.devspace-ultra\agent-locks -Kind Directory -Create` -> **`CREATE_EXIT=0`**
2. `-LiteralPath C:\Users\testuser\.devspace-ultra\agent-locks -Kind Directory` (strict) -> **`VERIFY_EXIT=0`**
3. `-LiteralPath C:\Users\testuser\.devspace-ultra\agent-locks -Kind Directory -AllowTrustedInherited` -> **`ALLOW_INHERITED_EXIT=0`**

### 2.4 Non-Modified Scope Verification (R04)

| Surface | Pre-Remediation | Post-Remediation | Status |
|---|---|---|---|
| Parent `C:\Users\testuser\.devspace-ultra` | `Owner: BUILTIN\Administrators`, `Protected: False`, SDDL `O:BAG:S-1-5-21-...-513D:AI(A;OICI;0x1200a9;;;...-1002)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;...-1000)` | Identical Owner, `Protected: False`, SDDL, and ACEs | **Unchanged** |
| `C:\Users\testuser\.devspace-ultra\agent-control` | `Owner: TESTPC\testuser`, `Protected: True`, SDDL `O:S-1-5-21-...-1000G:S-1-5-21-...-513D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;...-1000)` | Identical Owner, `Protected: True`, SDDL, and ACEs | **Unchanged** |
| `CodexSandboxUsers` local group | Present (`CodexSandboxUsers`) | Present (`CodexSandboxUsers`) | **Unchanged** |
| `devspace-ultra-config\.env` SHA-256 | `46D18AD51B7DE1D9453914B1B11D569E50CB6020435F36E8C55A522D8DB702A3` | `46D18AD51B7DE1D9453914B1B11D569E50CB6020435F36E8C55A522D8DB702A3` | **Unchanged** |
| `devspace-ultra-config\projects.json` SHA-256 | `E3DAC73FD166680908A749ADB72464888DDE5D67665C559BDAC3D38E0F167882` | `E3DAC73FD166680908A749ADB72464888DDE5D67665C559BDAC3D38E0F167882` | **Unchanged** |
| Recovery Budget files | `.recovery-budget.json`: absent, `.session-recovery.json`: absent | `.recovery-budget.json`: absent, `.session-recovery.json`: absent | **Unchanged** |

---

## 3. R05 & R06 — Release `139c5b9` D05–D07 Verification

### 3.1 Release, Helper & Scheduled Task

- **Release SHA**: `139c5b90b319e9a3e048fd2c83e7b217375717e9` (`C:\Users\testuser\AppData\Local\devspace-ultra-139c5b9\vnext`)
- **Native Helper (`shutdown-watcher-arm64.exe`)**:
  - `provision-native-helper.ps1 -Arch arm64 -VerifyOnly`: **PASS** (`binarySha256=2227fdc6a5cb397d9b35bf54b6221e1b204260135410ada382cc28024fc1b97e`, `sourceSha256=6091087304a67cee615cb8f9f9096584cc7edceea1e5d839830f283073d000d4`)
- **Scheduled Task**: `DevSpaceUltra_LocalAgent` migrated via `register-agent-task.ps1 -ReplaceExisting -SkipNativeHelper` (`TESTPC\testuser`, `Interactive`, `Limited`, `AtLogOn +10s`, `IgnoreNew`, `RestartOnFailure=3/1m`).

### 3.2 Initial `139c5b9` Run (R05 / D06)

- **Start**: `start-agent.ps1` -> `START_EXIT=0`, zero `IPC_ACL_INVALID` errors.
- **Processes (`instanceId=b4db67082278b51ec69fce5a5cc4f6df`)**:
  - Launcher (`wscript.exe`): PID `48712`, `CreationFileTimeUtc=134411050590536326`
  - Daemon (`agent-daemon.js`): PID `12428`, `CreationFileTimeUtc=134411050592241038`
  - Lifecycle Guard (`shutdown-watcher-arm64.exe --lifecycle-guard`): PID `24784`, `CreationFileTimeUtc=134411050609390628` (holding exclusive `8b33571e...lifecycle.guard` + `Local\DevSpaceUltra-Lifecycle-*` mutex)
  - Shutdown Watcher (`shutdown-watcher-arm64.exe`): PID `26948`, `CreationFileTimeUtc=134411050625674643` (`hwnd=6358362`)
  - Worker (`agent-cli.js`): PID `40376`, `CreationFileTimeUtc=134411050631430252` (`192.168.183.243:64128 -> 172.67.136.236:443`)
- **Schema v2 Records**:
  - `.daemon.lock` (`schemaVersion=2`, `bootEpochFingerprint=57d47bba1dc8e2f65519c0a3917ec13348c91d957bc9f5d58a694d5ac6356ea5`, `kernelBootRecordId=16980`, `kernelStartTimeUtc=2026-11-18T08:08:54.7762188Z`, `daemonProcess.creationFileTime=134411050592241038`, `workerProcess.creationFileTime=134411050631430252`).
  - `.control.json` (`schemaVersion=2`, `ipcSecret` redacted).
  - `.lock` (`schemaVersion=2`, `pid=40376`, `creationFileTime=134411050631430252`, `daemonInstanceId=b4db67082278b51ec69fce5a5cc4f6df`).
- **3 Consecutive Heartbeat ACKs (`check-status.ps1`)**:
  1. `2026-12-07T08:18:05.227Z` (`Age: 2487 ms`, `EXIT=0`)
  2. `2026-12-07T08:18:35.459Z` (`Age: 9034 ms`, `EXIT=0`)
  3. `2026-12-07T08:18:55.146Z` (`Age: 6073 ms`, `EXIT=0`)

### 3.3 Local Read-Only & Negative Permission Boundary Verification (R05)

Executed via `TaskExecutor` (`devspace-ultra-139c5b9\vnext\dist\local-agent\task-executor.js`) against `C:\Users\testuser\AppData\Local\devspace-ultra-config\projects.json` with `allowRawShell: false`:

- **Registered Projects (`3`)**: `mcp-newpc-smoke`, `sandbox`, `astor-tuneup-nextgen` — all `{read: true, write: false, test: false, build: false, hostExecution: false}`.
- **Positive Read-Only Checks (`5/5` PASS)**:
  - `local:list_projects` -> `count: 3`
  - `local:project_status` (`mcp-newpc-smoke`) -> `exists: true, gitDetected: true`
  - `local:list_directory` (`sandbox`, `.`) -> `entries: 2`
  - `local:git_status` (`mcp-newpc-smoke`) -> `branch: "master", isClean: true`
  - `local:read_file` (`sandbox`, `devspace-ultra-workstation2-production-deployment.md`) -> `sizeBytes: 7336`, `sha256: 9421b4b6c9ce255c279892ded5eb6adabcfa19745b5b761fb54e189f9f268fc4`
- **Negative Permission & Path Escape Checks (`7/7` Denied Fail-Closed)**:
  - `local:write_file` -> `LOCAL_PROJECT_WRITE_FORBIDDEN`
  - `local:patch_file` -> `LOCAL_PROJECT_WRITE_FORBIDDEN`
  - `local:create_directory` -> `LOCAL_PROJECT_WRITE_FORBIDDEN`
  - `local:run_tests` -> `LOCAL_PROJECT_PERMISSION_DENIED`
  - `local:build_project` -> `LOCAL_PROJECT_PERMISSION_DENIED`
  - `local:raw_shell` -> `RAW_SHELL_DENIED`
  - `local:read_file` (`../../.env`) -> `LOCAL_PROJECT_PATH_ESCAPE`
- *(Remote end-to-end MCP client verification is delegated to ChatGPT using its existing Client connection; no `CLIENT_TOKEN` or `ADMIN_SECRET` was added to Workstation-2.)*

### 3.4 Clean Stop & Restart Verification (R06 / D07)

1. **Graceful Stop (`139c5b9\vnext\scripts\windows\stop-agent.ps1`)**:
   - `STOP_EXIT=0`
   - Log: `Agent worker PID 40376 exited (code=0, signal=null, reason=CLEAN_STOP, lived=99s)`, `lockRetained=false`.
   - `.health.json`: `phase="STOPPED"`, `reason="OPERATOR_STOP"`, `exitCode=0`, `cleanShutdown: {"schemaVersion":2,"verified":true,"trigger":"IPC_SHUTDOWN","bootEpochFingerprint":"57d47bba...","daemonPid":12428,"daemonCreationFileTime":"134411050592241038","workerExitCode":0,"lockReleased":true,"stoppedAt":"2026-12-07T08:19:22.018Z"}`.
   - Verified zero remaining `wscript`, `agent-daemon`, `agent-cli`, or `shutdown-watcher` processes; `agent-locks` empty; Scheduled Task `Ready`.
2. **Restart (`139c5b9\vnext\scripts\windows\start-agent.ps1`)**:
   - `START_EXIT=0`
   - Log: `[DAEMON][CLEAN_START] Verified prior clean shutdown (v2, instance=b4db67082278b51ec69fce5a5cc4f6df, reason=OPERATOR_STOP).`
   - Log: `[DAEMON][SHUTDOWN_WATCHER] Native watcher ready (pid=57140, hwnd=7016704).`
   - **Active Final Processes (`instanceId=5a651e3ce91ba2d144a353264c529987`)**:
     - Launcher (`wscript.exe`): PID `54172`, `CreationFileTimeUtc=134411051803821653`
     - Daemon (`agent-daemon.js`): PID `54916`, `CreationFileTimeUtc=134411051804763346`
     - Lifecycle Guard (`shutdown-watcher-arm64.exe --lifecycle-guard`): PID `57520`, `CreationFileTimeUtc=134411051823645443`
     - Shutdown Watcher (`shutdown-watcher-arm64.exe`): PID `57140`, `CreationFileTimeUtc=134411051838214853`
     - Worker (`agent-cli.js`): PID `46060`, `CreationFileTimeUtc=134411051841046072` (`192.168.183.243:63544 -> 172.67.136.236:443`)
   - **3 Consecutive Post-Restart Heartbeat ACKs (`check-status.ps1`)**:
     1. `2026-12-07T08:19:56.060Z` (`Age: 5097 ms`, `EXIT=0`)
     2. `2026-12-07T08:20:16.092Z` (`Age: 3593 ms`, `EXIT=0`)
     3. `2026-12-07T08:20:36.104Z` (`Age: 1784 ms`, `EXIT=0`)
   - `consecutiveRapidExits = 0`, `lastExitClassification = null`, `recoveryPendingCommit = false`.

---

## 4. Rollback Plan & Final Status

- **Host-Level Rollback Target**:
  - Previous Release: `C:\Users\testuser\AppData\Local\devspace-ultra-df8152f\vnext` (`df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`, preserved intact)
  - Task & Service Config Backup: `C:\Users\testuser\AppData\Local\devspace-ultra-backups\pre-139c5b9-20261207\` (`DevSpaceUltra_LocalAgent.xml`, `service-config-df8152f.json`, `version-info.json`)
  - Procedure: Run `139c5b9\vnext\scripts\windows\stop-agent.ps1` (verify `CLEAN_STOP`, lock & guard released), re-register `DevSpaceUltra_LocalAgent` via `df8152f\vnext\scripts\windows\register-agent-task.ps1 -ReplaceExisting`, and run `df8152f\vnext\scripts\windows\start-agent.ps1` without deleting any uncommitted journals.
- **Final Agent Status**: **ONLINE** (`139c5b90b319e9a3e048fd2c83e7b217375717e9`, `win11-arm64-node2`, `Daemon PID 54916`, `Worker PID 46060`, `GATEWAY_ACK_RECENT`).
