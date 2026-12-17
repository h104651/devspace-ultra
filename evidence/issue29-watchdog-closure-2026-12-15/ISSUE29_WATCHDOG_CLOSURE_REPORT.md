# Issue #29 Final Gateway Session Lifecycle Closure (`2026-12-15`)

- **Repository**: `h104651/devspace-ultra`
- **Branch**: `fix/issue29-watchdog-session-lifecycle`
- **Base SHA**: `b7f676ce26374dfba64e978650f26926fa7b2d70`
- **Code & Test Closure Commit SHA**: `d863d6627a767a7c7af293813b35f0d0e75709df`
- **Untouched Reference SHAs**:
  - `origin/main`: `69478da115b81d13d0deecbbba39eacf48bdcbe5`
  - `PR #28 HEAD`: `469ae027747362e9c6d91467e12dc6008b981df5`
  - `origin/fix/vnext-recovery-deployment-preflight` (R06 R3 remote branch HEAD): `b7f676ce26374dfba64e978650f26926fa7b2d70`
  - Production Agent (`139c5b9`) and Cloudflare Production Deployment: untouched
- **Host**: `Workstation-1` (`TESTPC`, `win32/arm64`, Node `v22.24.0`)
- **S01 Admin Credential Status**: `BLOCKED` (isolated Gateway fixes & tests verified independently without Cloudflare remote admin/deploy credentials)

---

## G01 — Deterministic Reproduction Results (on Unmodified Base `b7f676ce`)

Raw log: `evidence/raw-logs/issue29-g01-baseline-repro-2026-12-15.log`

| Case | Result on `b7f676ce` | Observed Evidence |
| :--- | :--- | :--- |
| F1-1: `acceptWebSocket` -> Watchdog before `AGENT_REGISTER` | `REPRODUCED` | Pending socket closed 1ms after accept with `code=1008`, `reason="Session fenced"` |
| F1-2: Idle pending socket without `AGENT_REGISTER` | `REPRODUCED` | `alarm=undefined`; unregistered socket remained open with no deadline |
| F1-3: Authority Persist -> Watchdog before `serializeAttachment` | `REPRODUCED` | `authDuringGap=true`, `attDuringGap=null`, closed by watchdog (`code=1008`, `reason="Session fenced"`) |
| F1-4: Real `LocalAgentClient` pre-register `1008` close | `REPRODUCED` | Both `"Session fenced"` and `"Session fenced: authority missing"` before `AGENT_REGISTERED` triggered terminal `POLICY_REJECTED` with `scheduled=[]` |
| F2-1: Authority missing + stale residual peer socket | `REPRODUCED` | In `[ws2, ws1]` order, healthy `ws2` got `"Session fenced"` while stale `ws1` got `"Session fenced: authority missing"` |
| F2-2: Authority missing + same-process superseded peer (`seq=1` behind `seq=2`) | `REPRODUCED` | `ws2` received `"Session fenced"` due to residual `ws1` |
| F2-3: Authority missing + genuine competing healthy peer | `REPRODUCED` | Rejected with `"Session fenced"` (expected security behavior preserved) |
| F3-1: Disconnect SQLite `offline` vs concurrent `AGENT_REGISTER` `online` | `REPRODUCED` | `dbStatus=offline` overwrote `memoryStatus=online` while `hasAuth=true` |
| F3-2: In-flight `AGENT_HEARTBEAT` during disconnect | `REPRODUCED` | `sentAckAfterClose=true` after `sessionAuthority` was already cleared |
| F3-3: Socket closed between Authority Persist & `serializeAttachment` | `REPRODUCED` | `hasAuthority=true` remained orphaned after `wsClosed=true` |
| F3-4: Recovery Preflight + `handleSocketDisconnect` lock ordering | `NOT_REPRODUCED (NO_DEADLOCK)` | Returned `200 admitted=true` with `ws1Closed=true` |
| F4-1: `alarm()` Kaggle poll + concurrent `scheduleKagglePoll` | `REPRODUCED` | `task-2` was lost (`finalPollsKeys=[]`) when `alarm()` wrote back stale `polls` (with DO-faithful `structuredClone` storage) |
| F4-2: Concurrent `rearmUnifiedAlarm` overwriting earlier Kaggle alarm | `REPRODUCED` | `fastAlarmDeltaMs=2000` overwritten to `finalAlarmDeltaMs=30000` |
| F4-3: `AGENT_REGISTER` rearm pulling R2 retention to immediate spin | `REPRODUCED` | `afterAlarmDeltaMs=59999` pulled back to `afterRegisterDeltaMs=0` |
| F4-4: `alarm()` fault during `runWatchdogStaleEviction` | `REPRODUCED` | `watchdogDueAt` cleared to `undefined` in memory and `alarm` remained `undefined` |

---

## G02 — Minimal Safe Fixes (`d863d662`)

- **Changed Source Files**:
  - `vnext/src/gateway/connection-health-policy.ts`
  - `vnext/src/cloudflare/gateway-durable-object.ts`
- **Tracked Compiled Dist**:
  - `vnext/dist/gateway/connection-health-policy.js`
  - `vnext/dist/cloudflare/gateway-durable-object.js`
- **Added / Updated Tests**:
  - `vnext/tests/integration/issue29-watchdog-lifecycle.test.ts` (8 deterministic test groups)
  - `vnext/tests/run-issue29-windows-tests.ts`
  - `vnext/tests/run-all-tests.ts`
- **Summary of Fixes**:
  1. **F1 (Pending Registration Separation & Resource Bounds)**:
     - Added `PendingRegistrationAttachment` (`pendingRegistration: true`, `acceptedAt`, `registrationDeadlineAt = acceptedAt + PENDING_REGISTRATION_TTL_MS` with `PENDING_REGISTRATION_TTL_MS = 20_000`) and `MAX_PENDING_AGENT_SOCKETS = 64`.
     - `/ws/agent` enforces `MAX_PENDING_AGENT_SOCKETS` (opportunistically evicting already-expired pending sockets, rejecting overflow with `429`), attaches `PendingRegistrationAttachment`, and arms `rearmUnifiedAlarm()`.
     - Pending sockets cannot acquire `sessionAuthority`, execute tasks, receive capabilities, or extend sessions; expired pending sockets are closed (`1008, 'Registration timeout'`) by watchdog or if late `AGENT_REGISTER` arrives.
     - `inFlightRegistrations` protects an active `AGENT_REGISTER` during `await persistSessionAuthority()` while `serializeAttachment(attachmentData)` runs synchronously inside `withAuthorityPersistLock` immediately after persistence succeeds.
  2. **F2 (Authority Missing vs Residual Peer Evidence)**:
     - `sessionFenceReason` requires `socket` itself to have a healthy registered session (`isSessionHealthy`) and ignores a `peer` only when objective lifecycle/identity evidence proves it is residual: unregistered/closed, expired (`!isSessionHealthy`), or superseded by the exact same process (`canResumeSession(peerAtt, socketAtt)`).
     - `runWatchdogStaleEviction` evaluates fence reasons against an immutable `peersSnapshot` before closing sockets so behavior is independent of socket iteration order.
     - Genuine competing healthy peers (different/absent `reconnectProofHash` or non-advancing sequence), mismatched `sessionAuthority`, and revoked devices continue to return `'Session fenced'` (non-reconnectable `1008`).
  3. **F3 (Lock Order & Disconnect/Heartbeat Serialization)**:
     - Verified strict lock order: `withDeviceGate(deviceId)` -> `withAuthorityPersistLock()`.
     - `handleSocketDisconnect` acquires `withDeviceGate(deviceId)`, while `/api/agent/recovery/preflight` (already holding `withDeviceGate(authoritativeDeviceId)`) calls `handleSocketDisconnectUnderGate` directly to avoid reentrant deadlock.
     - `AGENT_REGISTER` checks `closedDuringRegister` inside `withAuthorityPersistLock` and rolls back `sessionAuthority` / `recoveryReservations` if the socket closed mid-persist.
     - `AGENT_HEARTBEAT` re-verifies socket openness and active `sessionAuthority` after `await this.storage.updateDeviceHeartbeat(...)` before renewing leases or sending `AGENT_HEARTBEAT_ACK`.
     - `runWatchdogStaleEviction` re-checks `isSessionHealthy(..., staleCheckNow)` inside `withDeviceGate` so a concurrent heartbeat refresh is not evicted.
  4. **F4 (Alarm Queue & R2 Retention Cooldown)**:
     - Added narrow `withAlarmQueue` lock (strictly independent of `withDeviceGate` and external I/O) to serialize `rearmUnifiedAlarm`, `scheduleKagglePoll`, and `alarm()`'s final merge of `KAGGLE_POLLS_STORAGE_KEY` without overwriting concurrently added polls or earlier alarm deadlines.
     - Tracked `lastRetentionCleanupAt` so unrelated `rearmUnifiedAlarm()` calls preserve the 60s retention cooldown after `cleanupExpiredArtifacts` inspects pending retention rows.
     - Wrapped `alarm()` watchdog/Kaggle poll execution in `try/finally` so `watchdogDueAt` is preserved and `rearmUnifiedAlarm` always rearms on fault.

---

## G03 — Security Negative Verification

Verified in `vnext/tests/integration/issue29-watchdog-lifecycle.test.ts` and `vnext/tests/integration/connection-lifecycle-fencing.test.ts`:
- Pending sockets attempting `TASK_CLAIM_POLL` receive `AUTH_REQUIRED` and close `1008` without claiming tasks or touching `sessionAuthority`.
- Pending sockets exceeding `PENDING_REGISTRATION_TTL_MS` or `MAX_PENDING_AGENT_SOCKETS` are rejected/closed.
- Genuine competing healthy peers (different or absent `reconnectProofHash`), revoked devices, and mismatched sessions still fail closed with `1008, 'Session fenced'`.
- Real `LocalAgentClient` loopback tests confirm:
  - Pre-register `1008` (`'Session fenced'`, `'Session fenced: authority missing'`, `'Registration timeout'`) -> terminal `POLICY_REJECTED`, no reconnect.
  - Registered `1008, 'Session fenced'` -> terminal `POLICY_REJECTED`, no reconnect.
  - Registered `1008, 'Session fenced: authority missing'` -> bounded `60/120/300s` recovery preserved.
  - Registered `1000, 'Heartbeat timeout'` -> ordinary transport reconnect.
- DO hibernation, atomic recovery reservation batch `put`, mutation audit fencing, and R2/Kaggle alarms remain intact.

---

## G04 — Windows W32Time Operational Sync

Raw record: `evidence/raw-logs/issue29-g04-w32time-sync-2026-12-15.json`

- Confirmed read-only prior to sync: zero active DevSpace processes, zero locks in `agent-locks`, no active recovery transaction or cooldown record, `w32time` service `Stopped`.
- Obtained explicit operator authorization via interactive confirmation.
- **Before sync** (`2026-12-15T10:07:27.0875981Z`): `w32tm /stripchart /computer:time.windows.com /samples:3 /dataonly` -> `-17.1492215s`, `-17.1678936s`, `-17.1679626s`.
- **Sync executed**: `Start-Service w32time`, `w32tm /resync /force`, `w32tm /resync` (`exit=0`, `Source: time.windows.com,0x9`, `Stratum: 5`, `ReferenceId: 0x14BD4F48`).
- **After sync**: `w32tm /stripchart /computer:time.windows.com /samples:3 /dataonly` -> `+00.0086177s`, `-00.0348229s`, `-00.0803778s`.
- Recovery Ticket TTL (`30_000 ms`) and time-safety checks in source code were NOT modified or relaxed.

---

## G05 — Consolidated Local Verification Results

- **Root `npm run build` (`verify:ultra`) & `npm pack --dry-run`**: PASS (`exit=0`, `evidence/raw-logs/issue29-watchdog-root-build-and-pack-2026-12-15.log`)
- **`vnext` `npm run build` (`tsc`) & Tracked Dist Parity**: PASS (`git diff --exit-code -- dist` = `0`, 0 untracked files in `dist`, `evidence/raw-logs/issue29-watchdog-vnext-build-and-dist-parity-2026-12-15.log`)
- **`npx ts-node tests/run-issue29-windows-tests.ts`**: PASS (`65 passed, 0 failed`, `exit=0`, `evidence/raw-logs/issue29-watchdog-issue29-tests-2026-12-15.log`)
- **`npx ts-node tests/run-issue31-windows-tests.ts`**: PASS (`34 passed, 0 failed`, `exit=0`, `evidence/raw-logs/issue29-watchdog-issue31-tests-2026-12-15.log`)
- **`npx ts-node tests/run-r06-windows-tests.ts`**: PASS (`24 passed, 0 failed`, `exit=0`, `evidence/raw-logs/issue29-watchdog-r06-tests-2026-12-15.log`)
- **Full `npx ts-node tests/run-all-tests.ts`**: PASS (**54/54 suites, 821 passed, 0 failed, exit=0**, `evidence/raw-logs/issue29-watchdog-run-all-tests-2026-12-15.log`)

---

## WORK1 (`2026-12-16`) — Final Safety Boundary Closure (`B01`–`B04`)

- **Base SHA**: `4b4339f290f658f5b33dc00de02261b6b3d186e1`
- **WORK1 Code & Test Closure Commit SHA**: `47f891dfb9a99aaaa8ba01fb39a94403761f993c`
- **Code Diff Patch**: `evidence/raw-logs/issue29-work1-code-diff-2026-12-16.patch`
- **S01 Admin Credential Status**: `BLOCKED` (unchanged; historical production `Session fenced` exact trigger remains unconfirmed / unproven)
- **Changed Source Files**:
  - `vnext/src/cloudflare/gateway-durable-object.ts`
  - `vnext/src/cloudflare/sqlite-storage-adapter.ts`
  - `vnext/src/storage/task-store.ts`
- **Tracked Compiled Dist**:
  - `vnext/dist/cloudflare/gateway-durable-object.js`
  - `vnext/dist/cloudflare/sqlite-storage-adapter.js`
  - `vnext/dist/storage/task-store.js`
- **Updated Tests**:
  - `vnext/tests/integration/issue29-watchdog-lifecycle.test.ts` (added deterministic `B01`–`B04` boundary suites; total 12 test groups)

### WORK1 Boundary Closures

1. **B01 — Immutable Peer Classification (`gateway-durable-object.ts`)**:
   - Replaced shallow `peersSnapshot = [...sockets]` with frozen immutable `PeerSnapshotEntry` snapshots (`snapshotPeer` + `freezeAttachmentSnapshot`) capturing `socket`, `isOpen`, `attachment`, and `inFlight` state before any close/disconnect mutation.
   - `runWatchdogStaleEviction` now completes all fencing and pending-timeout classifications against the immutable snapshot in Phase 1 before executing any closes/disconnects, and re-verifies live safety conditions in Phase 2 prior to closing sockets without recomputing `sessionFenceReason` from mutated peer states.
   - Verified deterministically in both `A/B` and `B/A` socket orders for genuine competing healthy peers (`'Session fenced'` on both) while preserving `'Session fenced: authority missing'` recovery for same-process higher-sequence and stale residual peer cases.

2. **B02 — Durable Rollback Failure (`gateway-durable-object.ts`, `sqlite-storage-adapter.ts`, `task-store.ts`)**:
   - Removed `.catch(() => {})` on authority and atomic recovery-reservation rollback paths; added unified `rollbackAuthorityAfterPersist` handling post-persist socket closure, deadline expiration, and `serializeAttachment` failure.
   - On rollback persistence failure, keeps in-memory `sessionAuthority` / `recoveryReservations` aligned with the last durably persisted state, records `DURABLE_AUTHORITY_ROLLBACK_FAILED` in SQLite `audit_logs`, persists `agent-durable-uncertainty-v1` in DO KV storage when available, blocks device local dispatch via `TaskStore.blockDeviceLocalDispatch`, and fails closed across `getActiveSession`, `connectionManagerFacade`, `/api/agent/recovery/preflight` (`409 DURABLE_STATE_UNCERTAIN`), `AGENT_REGISTER`, and `webSocketMessage`.
   - Reconstructs uncertainty across DO re-initialization (`initializeFromDurableStorage`) from both KV `agent-durable-uncertainty-v1` and SQLite `audit_logs` (`listDurableUncertaintyEventsSync`), and supports explicit admin-authenticated reconciliation via `POST /admin/devices/:deviceId/reconcile-durable-state`.

3. **B03 — In-flight Registration Deadline (`gateway-durable-object.ts`)**:
   - `InFlightRegistrationEntry` now tracks `registrationDeadlineAt` across async pre-registration steps (`listTasks`) and `withAuthorityPersistLock` / `persistSessionAuthority` / `persistRecoveryAndSessionAuthorityAtomic`.
   - `runWatchdogStaleEviction`, `hasDuePendingRegistrationSocket`, and `rearmUnifiedAlarmLocked` enforce `registrationDeadlineAt` on in-flight sockets, evicting expired in-flight pending sockets (`1008, 'Registration timeout'`) without leaving permanent pending sockets or causing immediate alarm spin.
   - Post-persist expiration triggers B02 safe rollback without publishing a session. Kept `MAX_PENDING_AGENT_SOCKETS = 64` and zero execution authority for unregistered sockets.

4. **B04 — Alarm Fault & Concurrent Schedule (`gateway-durable-object.ts`)**:
   - Moved `cleanupExpiredArtifacts(now)` inside `alarm()`'s `try` control flow, logging `ALARM_CLEANUP_FAILED`, preserving R2 retention cooldown and watchdog/Kaggle execution, and rethrowing cleanup errors after alarm rearm.
   - Removed silent `.catch(() => {})` on alarm rearm (`alarm.finally`, `persistArtifactPayload`, `ARTIFACT_FINISH`, `LARGE_ARTIFACT_BEGIN`/`LARGE_ARTIFACT_FINISH`), logging `ALARM_REARM_FAILED` and propagating combined `ALARM_EXECUTION_AND_REARM_FAILED` / `rearmErr` on fault.
   - Added monotonic `scheduleSeq` and `scheduleToken` to `PendingKagglePoll` so concurrent `scheduleKagglePoll` updates to an earlier or equal `dueAt` (or updated `kernelSlug`) for the same task are never overwritten or deleted by an in-flight `alarm()` snapshot.

### WORK1 Limited Acceptance Results (on `47f891dfb9a99aaaa8ba01fb39a94403761f993c`)

- **`vnext` `npm run build` (`tsc`) & Tracked Dist Parity**: PASS (`exit=0`, `git diff --exit-code -- vnext/dist` = `0`, 0 untracked files in `vnext/dist`, `evidence/raw-logs/issue29-work1-vnext-build-and-dist-parity-2026-12-16.log`)
- **B01–B04 Deterministic Lifecycle Tests (`runIssue29WatchdogLifecycleTests`)**: PASS (`12 passed, 0 failed`, `exit=0`, `evidence/raw-logs/issue29-work1-b01-b04-tests-2026-12-16.log`)
- **All Issue #29 Tests (`npx ts-node tests/run-issue29-windows-tests.ts`)**: PASS (`69 passed, 0 failed`, `exit=0`, `evidence/raw-logs/issue29-work1-issue29-tests-2026-12-16.log`)
- **Issue #31 Gateway Recovery / Authority Persistence Tests (`runIssue31BootRecoveryUnitTests` + `runIssue31GatewayRecoveryTests`)**: PASS (`8 passed, 0 failed` + `7 passed, 0 failed`, `exit=0`, `evidence/raw-logs/issue29-work1-issue31-gateway-recovery-tests-2026-12-16.log`)
- **Full 821-test regression**: Deferred until WORK1 + WORK2 merge per scope.
