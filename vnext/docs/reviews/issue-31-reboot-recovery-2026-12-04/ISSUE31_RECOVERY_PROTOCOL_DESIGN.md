# Issue #31 — Boot-Aware Ownership & Recovery Protocol Design (`ISSUE31_RECOVERY_PROTOCOL_DESIGN.md`)

- **Repository**: `h104651/devspace-ultra`
- **Frozen Base SHA**: `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`
- **Engineering Branch**: `fix/vnext-issue-31-reboot-recovery`

---

## 1. Design Goals & Non-Negotiable Invariants

1. **Zero Unintended Mutations**: Never delete unknown locks, never replay uncertain mutations, never clear `.session-recovery.json`.
2. **Least Privilege**: Local Agent never holds `ADMIN_SECRET` or `MASTER_SECRET`; uses only its existing device-scoped `AGENT_TOKEN`.
3. **Fail-Closed Default**: Missing/corrupt/legacy records, ACL violations, same-boot residuals, indeterminate PIDs, unavailable Gateway, or unacknowledged stale mutations all halt safely with exit code `0` (`FAIL_CLOSED`) and diagnostic telemetry.
4. **Anti-TOCTOU**: Gateway preflight eligibility does not grant permanent permission; final admission is atomically re-verified and committed inside the single-threaded `GatewayDurableObject` during `AGENT_REGISTER`.

---

## 2. Part A — Ownership & Control Record Schema v2

All files reside inside ACL-verified private directories (`%USERPROFILE%\.devspace-ultra\agent-control\` and `agent-locks\`) validated by `ipc-private-acl.ps1`.

### 2.1 `<deviceHash>.daemon.lock` (Schema v2)
```json
{
  "schemaVersion": 2,
  "deviceId": "win11-arm64-workstation",
  "instanceId": "6666c5fe379c8612638321d7716d9f12",
  "startedAt": 1796264673611,
  "bootIdentity": {
    "schemaVersion": 1,
    "platform": "win32",
    "arch": "arm64",
    "kernelBootRecordId": 202444,
    "kernelStartTimeUtc": "2026-12-03T09:39:59.3555894Z",
    "kernelBootMode": 0,
    "kernelBootTypeRecordId": 202452,
    "kernelBootType": 0,
    "eventLogStartRecordId": 202434,
    "prefetchBootId": 59,
    "bootEpochFingerprint": "6ebc9284..."
  },
  "daemonProcess": {
    "pid": 21344,
    "creationFileTime": "134407574736110000",
    "parentPid": 20100,
    "executablePath": "C:\\Program Files\\nodejs\\node.exe",
    "commandLineHash": "a1b2c3..."
  },
  "workerProcess": {
    "pid": 11380,
    "creationFileTime": "134407574762200000",
    "nonce": "ab1dae78-c034-4336-a4f2-db1306376612"
  },
  "recoveryState": {
    "recoveredFromInstanceId": null,
    "recoveryJournalId": null,
    "recoveredAt": null
  }
}
```
- **Note on `workerProcess`**: Populated atomically after `spawn` + `AGENT_STARTED` verification (initially `null` before worker launch; updated via atomic write when `ownerPath` ownership is confirmed).
- **Backward Compatibility & Legacy Rejection**:
  - Records without `schemaVersion: 2`, or missing `bootIdentity.kernelBootRecordId` / `daemonProcess.creationFileTime`, are classified as **`LEGACY_RECORD_UNVERIFIABLE`** and **NEVER** auto-cleared (`[Decision / Rationale]`: eliminates false recovery on legacy pre-Issue-31 records lacking OS-authoritative identity).

### 2.2 `<deviceHash>.lock` (Worker Lock, v2)
- Retains existing fields `{ pid, deviceId, startedAt, nonce }` for compatibility with `service-common.ps1` and `agent-cli.ts`, plus additive fields:
  `schemaVersion: 2`, `creationFileTime`, `bootEpochFingerprint`, `daemonInstanceId`.

### 2.3 `<deviceHash>.control.json` & `<deviceHash>.health.json`
- `.control.json`: Retains all existing fields (including `ipcSecret` which is never logged or copied into audit reports) plus `schemaVersion: 2`, `daemonCreationFileTime`, `workerCreationFileTime`, `bootEpochFingerprint`.
- `.health.json`: Retains `version: 1` compatibility for `ipc-control.js` and `monitor-agent-health.js`, adding optional `recoveryOutcome` (`{ state, reason, recordedAt, backupDirName }`) for operator diagnosis of startup/recovery refusals without exposing secrets.

---

## 3. Part B — Device-Authenticated Gateway Reconciliation & Anti-TOCTOU Protocol

### 3.1 Why `AGENT_TOKEN` Only (No Admin Secret)
- `[Source Code]` (`vnext/src/security/auth-manager.ts:74-114`): `AGENT_TOKEN` is an HMAC-SHA256 signed token with `type: 'device'`, `subjectId: deviceId`, `tokenId`, and `scopes` (`device:connect`, `local:*`).
- The Gateway validates `AGENT_TOKEN` and restricts queries/mutations **strictly to `payload.subjectId`** (`authoritativeDeviceId`), granting zero visibility into other devices, clients, or admin controls.

### 3.2 Two-Phase Recovery Handshake

```text
Local Daemon (has AGENT_TOKEN)                      GatewayDurableObject (single-threaded)
──────────────────────────────                      ──────────────────────────────────────
1. Local pre-checks pass:
   - Private ACLs verified
   - Cur BootIdentity != Prev BootIdentity
   - Old daemon/worker PID+CreationTime absent/reused
   - Acquire exclusive .recovery.lock (O_EXCL)
   - NO residual locks touched yet!

2. POST /api/agent/recovery/preflight  ───────────> 3. Validate Bearer AGENT_TOKEN (device)
   Headers: Authorization: Bearer <AGENT_TOKEN>        Verify:
   Body: {                                             a) Device exists & status != 'revoked'
     deviceId,                                         b) KillSwitch: !globalEmergencyStop &&
     previousInstanceId,                                  !disableLocalAgentExecution &&
     previousBootFingerprint,                             !isDeviceRevoked(deviceId)
     currentBootFingerprint                            c) Zero active healthy session for deviceId
   }                                                      (evict expired zombie socket first if needed)
                                                       d) Zero active tasks (claimed/ack/running)
                                                          owned by deviceId
                                                       e) Zero unacknowledged 'stale' mutation
                                                          tasks / interrupted side-effect attempts
                                                          for deviceId
                                                       f) Atomically mint single-use ticket (30s TTL)
                                                          stored in DO: recovery-ticket:<deviceId>
                                       <─────────── 4. 200 OK { admitted: true, recoveryTicket,
                                                                expiresAt, diagnostics }
                                                       (or 409/403 { admitted: false, reason })

5. Execute Local Recovery Transaction:
   - Write Recovery Journal: ARCHIVING_RESIDUALS
   - Move residuals to ACL-protected backup dir
   - Verify backup file ACLs
   - Write Recovery Journal: ARCHIVED -> SPAWNING_WORKER
   - Acquire new .daemon.lock (v2)
   - Spawn agent-cli.js; pass recoveryTicket via
     private parent-child Node IPC (never CLI/disk!)

6. WebSocket /ws/agent AGENT_REGISTER  ───────────> 7. Inside DO webSocketMessage (atomic turn!):
   { ..., recoveryTicket }                             a) Re-verify token, revocation, kill switch
                                                       b) Verify & CONSUME recoveryTicket (1-use,
                                                          unexpired, matching deviceId)
                                                       c) Re-verify ZERO incumbent healthy session,
                                                          ZERO active tasks, ZERO unacknowledged
                                                          stale mutations (closes TOCTOU!)
                                                       d) Commit new sessionAuthority & reply
                                       <───────────       AGENT_REGISTERED
8. Daemon marks Journal: COMMITTED
   Releases .recovery.lock
```

### 3.3 Exact Gateway Admission & Stale Mutation Rules
1. **Unresolved Mutations (`UNRESOLVED_MUTATION_AUDIT_REQUIRED`)**:
   - Inspect all tasks in `TaskStore` where `task.backend === 'local'` and (`task.targetDeviceId === deviceId` or `task.lease?.claimedBy === deviceId` or `task.attempts?.some(a => a.claimedBy === deviceId)`):
     - If `task.status IN ('claimed', 'acknowledged', 'running')`:
       - Call `recoverStaleTasks()` first only for expired leases (`now > leaseExpiresAt`).
       - If any task remains `claimed`/`acknowledged`/`running` (lease still active!): **DENY (`INFLIGHT_TASK_ACTIVE`)**.
     - If `task.status === 'stale'` AND `isSideEffectCapability(task.capability)` AND `!task.metadata?.operatorReconciledAt`:
       - **DENY (`UNRESOLVED_MUTATION_AUDIT_REQUIRED`)**.
     - If `task.status === 'queued'` (e.g., `task-1dfcf99abf746e4e` `local:list_projects` in the Dec 4 incident, zero active attempts): **ALLOW** (queued work has not executed yet).
   - **Operator Reconciliation Endpoint** (`POST /api/admin/tasks/:taskId/acknowledge-stale` with `ADMIN_SECRET`): Allows an operator after auditing disk state to mark a `stale` mutation task with `metadata.operatorReconciledAt` + `operatorReconciledBy`, unblocking future automatic reboot recovery without deleting audit history.
2. **Zombie Session Handling during Preflight**:
   - If a WebSocket for `deviceId` is still attached in the DO:
     - If `isSessionHealthy(att, now, HEARTBEAT_TTL_MS)` is `true` -> **DENY (`ACTIVE_SESSION_EXISTS`)**. (Wait: if the OS just rebooted within <45s, the agent retries preflight after bounded short delay or exits cleanly; never evicts a healthy session!).
     - If `!isSessionHealthy(att, now, HEARTBEAT_TTL_MS)` -> run `handleSocketDisconnect` / `failTasksForSupersededSession` first; if that turns an in-flight mutation task into `stale`, the subsequent mutation check automatically **DENIES** (`UNRESOLVED_MUTATION_AUDIT_REQUIRED`)!
3. **Why Not Skip `recoveryTicket` on Normal Non-Recovery Startups?**
   - Normal clean startup (zero residual locks) does not need a `recoveryTicket`; however, even on normal `AGENT_REGISTER`, `GatewayDurableObject` should **also** check for unresolved `stale` mutation tasks (`!task.metadata?.operatorReconciledAt`) before admitting a device (`[Decision / Rationale]`: prevents a device from bypassing an unresolved mutation audit via manual startup too, while existing non-mutation tests remain 100% compatible!).

---

## 4. Part C — Local Recovery Transaction & Journal

### 4.1 Concurrency & File Locking
- Before evaluating or touching any residual file, the daemon acquires `<deviceHash>.recovery.lock` using `fs.openSync(recoveryLockPath, 'wx', 0o600)` containing `{ pid, creationFileTime, instanceId, bootEpochFingerprint }`.
- If `.recovery.lock` already exists:
  - Check if its `{ pid, creationFileTime }` is still live (`SAME_PROCESS_STILL_ALIVE`) -> fail closed (`RECOVERY_IN_PROGRESS_CONCURRENT_STARTUP`).
  - If from an **earlier** boot (`verifyConfirmedNewBoot` passes) or an interrupted same-boot recovery -> see Section 4.3 (`INTERRUPTED_RECOVERY_RECONCILIATION`).

### 4.2 Private Audit Backup Archival
- Backup root: `%LOCALAPPDATA%\devspace-ultra-backups\reboot-recovery-<timestamp>-<shortInstanceId>\` (with `agent-control\` and `agent-locks\` subdirs).
- **Mandatory ACL verification**:
  - Every directory (`backups` root, recovery dir, `agent-control`, `agent-locks`) is created/verified via `ipc-private-acl.ps1 -Kind Directory -Create`.
  - Every residual file (`daemon.lock`, `control.json`, `health.json`, `.lock`, `.ipc` dirs) is verified via `ipc-private-acl.ps1 -Kind File` / `Directory` **before** reading or moving. Any reparse point, unexpected owner, or loose ACE causes immediate **FAIL-CLOSED** (`IPC_ACL_INVALID`).
- **Residual Artifacts Scope**: Moves **only** artifacts matching `<deviceHash>` (`daemon.lock`, `control.json`, `health.json`, `.lock`, `<deviceHash>.<prevInstanceId>.ipc`). **Never** touches `.session-recovery.json`, `.env`, `projects.json`, logs, or other devices' files!
- **Cross-volume safety**: Backup dir on `%LOCALAPPDATA%` and `%USERPROFILE%\.devspace-ultra` are normally on `C:`; if `renameSync` throws `EXDEV` (e.g., redirected profile), copy with `O_EXCL` (`wx`) + `fsync` + verify `ipc-private-acl.ps1` + unlink source, never deleting source until backup copy is verified!

### 4.3 Recovery Journal State Machine & Crash Interruption
File: `<controlDir>\<deviceHash>.recovery-journal.json` (written via `atomicJson`, ACL-verified).

States:
1. `PREFLIGHT_VERIFIED`: Gateway admitted recovery; residual files NOT moved yet.
   - *Crash here*: Zero local state mutated; next boot/attempt re-runs preflight from scratch safely.
2. `ARCHIVING_RESIDUALS`: Moving residual files into `backupDir`.
   - *Crash here*: Some files may be in `backupDir`, some still in `controlDir`/`lockDir`. On next start, if `verifyConfirmedNewBoot` holds (or journal records `targetBootFingerprint === curBoot.bootEpochFingerprint` and journal's own `daemonProcess` is dead!), daemon sees the in-progress journal for **this exact recovery**, re-requests a fresh Gateway preflight, finishes moving any remaining residual files belonging to `previousInstanceId` into the same `backupDir`, and proceeds!
3. `ARCHIVED`: All residuals safely inside `backupDir`.
   - *Crash here*: On next start, daemon sees `ARCHIVED` journal (`targetBootFingerprint === curBoot.bootEpochFingerprint`), re-validates Gateway preflight, claims `.daemon.lock` (v2), and spawns worker.
4. `SPAWNING_WORKER`: `.daemon.lock` (v2) acquired; spawning `agent-cli.js` with single-use `recoveryTicket`.
   - *Crash here*: If `agent-cli.js` fails `AGENT_REGISTER` (`POLICY_REJECTED`), daemon logs `FAIL_CLOSED`, updates journal to `FAILED_CLOSED`, leaves `.daemon.lock` / backup intact for operator audit, and exits `0`.
5. `COMMITTED`: `agent-cli.js` reported `AGENT_REGISTERED` over parent IPC. Daemon updates journal to `COMMITTED` (or archives journal into `backupDir` for complete audit trail) and releases `.recovery.lock`.

### 4.4 Gateway Unavailability Policy
- `[Decision / Rationale]`: If Gateway is unreachable (`ENOTFOUND`, `ECONNREFUSED`, `5xx`, timeout) during `POST /api/agent/recovery/preflight`:
  - Daemon **DOES NOT** move or delete any residual lock!
  - At initial logon (`AtLogOn +10s`), Wi-Fi/DHCP may take `10–30s` to stabilize. Daemon may perform a short bounded preflight retry (e.g., up to 3 attempts at `5s / 10s` = `15s` total) **without touching any residual lock**, and if still unreachable, release `.recovery.lock` (if acquired), record `health.json = { phase: 'FAIL_CLOSED', reason: 'GATEWAY_UNAVAILABLE_RECOVERY_DEFERRED' }`, and exit `0` (or let `monitor-agent-health.js` surface `ALERT`). Never recover offline without Gateway proof!
  - *(Note: When invoked via `start-agent.ps1`, `start-agent.ps1` waits up to `15s`; if Gateway is unreachable, `start-agent.ps1` exits non-zero cleanly and no lock was deleted.)*
