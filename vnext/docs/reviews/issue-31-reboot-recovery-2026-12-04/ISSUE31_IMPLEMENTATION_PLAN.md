# Issue #31 — Phased Implementation Plan (`ISSUE31_IMPLEMENTATION_PLAN.md`)

- **Repository**: `h104651/devspace-ultra`
- **Frozen Base SHA**: `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`
- **Engineering Branch**: `fix/vnext-issue-31-reboot-recovery`
- **Prerequisite Gate**: Independent ChatGPT review approval of Phase 1 documents before writing Phase 2 production code.

---

## 1. Phase 2 Engineering Scope & File Map

### 1.1 Windows Boot Identity & Process Identity Module
- **New**: `vnext/scripts/windows/windows-boot-identity.js`
  - `probeWindowsBootIdentity()`: Queries `wevtutil.exe` (`Kernel-General` `12`, `EventLog` `6005`, optional `Kernel-Boot` `27`) + `reg.exe` (`PrefetchParameters\BootId`) with strict schema validation and fail-closed errors (`BOOT_IDENTITY_UNAVAILABLE`).
  - `verifyConfirmedNewBoot(prev, cur)`: Enforces strict `EventRecordID` monotonicity + `kernelStartTimeUtc` change + no regression on `prefetchBootId` + rejection of `BootType === 2` (Hibernate resume).
  - `probeProcessIdentity(pid)`: Queries exact 64-bit `StartTime.ToFileTimeUtc()` + `Win32_Process` (`ParentProcessId`, `ExecutablePath`, SHA-256 `CommandLine`) via `powershell.exe -NoProfile -NonInteractive`. Classifies `SAME_PROCESS_STILL_ALIVE`, `PID_REUSED_BY_UNRELATED_PROCESS`, `PROCESS_ABSENT`, or throws `PROCESS_STATUS_INDETERMINATE` (fail-closed).
- **New**: `vnext/scripts/windows/recovery-transaction.js`
  - Owns `.recovery.lock` (`O_EXCL`), ACL verification of `controlDir`, `lockDir`, backup directory, residual files, and `.recovery-journal.json` state machine (`PREFLIGHT_VERIFIED` -> `ARCHIVING_RESIDUALS` -> `ARCHIVED` -> `SPAWNING_WORKER` -> `COMMITTED` / `FAILED_CLOSED`).
  - Preserves `.session-recovery.json`, `.env`, `projects.json`, logs, and other devices' state untouched.

### 1.2 Daemon, Worker & Management Scripts
- **Modify**: `vnext/scripts/windows/agent-daemon.js`
  - Upgrade `.daemon.lock` & `.control.json` to Schema v2 (`bootIdentity`, `daemonProcess`, `workerProcess`).
  - Enforce `assertPrivateDirectory(lockDir, true)` on Windows.
  - On `EEXIST` of `.daemon.lock` or residual `.control.json`: invoke `attemptCrossBootRecovery()` (or fail closed immediately with explicit diagnostic reason in `health.json` if same-boot, legacy v1, live/reused check fails, ACL invalid, or Gateway rejects/unreachable).
  - Keep `SIGHUP` + `SIGINT` + `SIGTERM` + Layer-1 shutdown watcher support (see Section 1.4).
  - Pass single-use `recoveryTicket` to `agent-cli.js` via private parent-child Node IPC (`START_WITH_RECOVERY_TICKET` or `AGENT_STARTED` handshake — never CLI argv or disk!).
- **Modify**: `vnext/src/cli/agent-cli.ts` & `vnext/src/local-agent/client.ts` & `vnext/src/types/gateway.ts`
  - Support optional `recoveryTicket` on `AGENT_REGISTER` (passed in-memory via parent IPC from `agent-daemon.js` when supervised recovery occurred).
  - Write Schema v2 fields (`creationFileTime`, `bootEpochFingerprint`, `daemonInstanceId`) into worker `.lock` while remaining compatible with `service-common.ps1`.
- **Modify**: `vnext/scripts/windows/service-common.ps1` & `vnext/scripts/windows/ipc-control.js`
  - `Assert-ServiceStatus`: Prefer exact 64-bit `StartTime.ToFileTimeUtc()` comparison when `creationFileTime` is present in v2 records; keep `±15000 ms` check only for legacy compatibility if needed.
  - `ipc-control.js status`: Expose `lastKnownHealth` + `recoveryDiagnostic` (read-only) when offline due to startup/recovery refusal.

### 1.3 Gateway Reconciliation & Anti-TOCTOU Endpoints
- **Modify**: `vnext/src/cloudflare/gateway-durable-object.ts`
  - Add `POST /api/agent/recovery/preflight` authenticated strictly with `Bearer <AGENT_TOKEN>` (`type === 'device'`, `subjectId === deviceId`, not revoked).
  - Inspect device status, `KillSwitch`, active sessions (`isSessionHealthy`), active tasks, and unacknowledged `stale` side-effect tasks (`isSideEffectCapability(task.capability) && !task.metadata?.operatorReconciledAt`).
  - Atomically persist short-lived (`30s`) single-use `recovery-ticket:<deviceId>` in DO storage (`recoveryTicket` = `crypto.randomUUID()` / 128-bit token).
  - In `webSocketMessage` (`AGENT_REGISTER`): validate and **consume** `recoveryTicket` (if supplied or required when prior `stale`/recovery state existed) and atomically re-verify all invariants before setting `sessionAuthority`.
  - Add `POST /api/admin/tasks/:taskId/acknowledge-stale` (`ADMIN_SECRET` protected) so operators can mark audited `stale` mutations as reconciled (`operatorReconciledAt`).
- **Modify**: `vnext/src/gateway/server.ts` & `vnext/src/gateway/connection-manager.ts` & `vnext/src/storage/task-store.ts`
  - Mirror the exact same `/api/agent/recovery/preflight`, `/api/admin/tasks/:taskId/acknowledge-stale`, and `AGENT_REGISTER` `recoveryTicket` + stale-mutation admission checks in Node `GatewayServer` / `TaskStore` for full test parity.

### 1.4 Layer-1 Graceful Shutdown Watcher (R04)
- **Add**: `vnext/scripts/windows/shutdown-watcher.ps1` (or equivalent lightweight Win32 helper evaluated in Phase 2 benchmark).
  - Spawned by `agent-daemon.js` in the same `RunLevel Limited` interactive user session (`windowsHide: true`).
  - Creates a hidden `.NET` `NativeWindow` (`SetProcessShutdownParameters(0x3FF, SHUTDOWN_NORETRY)`), intercepts `WM_QUERYENDSESSION` / `WM_ENDSESSION`, and sends authenticated `SHUTDOWN` (`timeoutMs = 3500`) over the daemon's existing private mailbox (`ipc-security.js` / `ipc-control.js`), logging `GRACEFUL_OS_SHUTDOWN_INITIATED`.
  - `[Unverified Assumption]`: Memory overhead (~94 MB for PowerShell WinForms vs compiled tiny helper) and actual Windows 11 restart behavior under `Restart Apps` / `WaitToKillAppTimeout` must be benchmarked and verified in Phase 2; if memory overhead is too high, evaluate a minimal signed/reproducibly built C# helper or keep Layer-1 opt-in via `service-config.json` while Layer-2 handles all unclean restarts deterministically.

---

## 2. Rollout & Compatibility Strategy

1. **Additive Gateway-First Deployment**:
   - Deploy Gateway first (once CI + independent review pass + operator authorizes).
   - Existing `df8152f` agents continue operating unmodified (existing `AGENT_REGISTER` without `recoveryTicket` remains valid when no unacknowledged `stale` mutation blocks the device).
   - New Issue #31 daemon against an **old** Gateway receives `404` on `POST /api/agent/recovery/preflight` -> **fails closed cleanly** (`GATEWAY_RECOVERY_ENDPOINT_UNSUPPORTED`), never bypassing reconciliation.
2. **Compiler Equivalence & CI**:
   - Rebuild `vnext/dist/**` cleanly (`npm run build`), synchronize tracked `dist/` artifacts, and ensure `git diff --exit-code` CI gate passes.
   - Add dedicated unit + integration tests in `vnext/tests/` covering all 17 acceptance matrix cases (with injectable/mockable Windows Boot Identity & Process probes in CI plus real native Windows process/ACL/IPC tests on `windows-latest` and physical `win32/arm64`).
3. **Canary & Rollback**:
   - Upgrade Gateway -> Canary on `Workstation-1` (`win11-arm64-workstation`) -> Verify isolated + real physical reboot -> Upgrade `Workstation-2` (`win11-arm64-node2`).
   - Rollback: Drain via `stop-agent.ps1`, switch `service-config.json` `releaseDir` back to `df8152f`, start cleanly. No Gateway DB schema breaking migration (`metadataJson` already stores task `metadata`).

---

## 3. Unresolved Questions for ChatGPT Independent Review

1. **Existing Historical `stale` Tasks on Production Devices**: Confirm via read-only DO SQLite check before Phase 2 rollout whether any historical `stale` side-effect rows exist in `tasks` for `WS1` or `WS2` (note: Dec 4 inventory showed `0` active and `553 succeeded / 33 failed / 8 cancelled / 1 queued`, let's verify `0 stale` across all historical rows too, or seed `operatorReconciledAt` only via audited admin workflow if any legacy `stale` row exists).
2. **Layer-1 Watcher Implementation Trade-off**: PowerShell `NativeWindow` (~`94 MB` RAM, zero binary build/signing needed on x64+ARM64) vs minimal compiled `.NET`/C Win32 watcher (`< 5 MB` RAM, requires dual-arch reproducible build). Recommend confirming preference before Phase 2 implementation.
3. **Gateway Unreachable at Boot Retry Window**: Confirm whether `agent-daemon.js` should wait up to `15–30s` (3 preflight attempts before exiting `0` fail-closed without touching locks) when Wi-Fi/DHCP is still initializing after logon, or exit `0` immediately on first network failure.
4. **Fast Startup (`BootType = 1`)**: Confirm keeping `BootType = 1` fail-closed initially until physically tested on a `HiberbootEnabled = 1` host.
