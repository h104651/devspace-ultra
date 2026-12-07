# Issue #31 — Phase 2F Recovery Safety Hardening Verification Evidence

- **Repository**: `h104651/devspace-ultra`
- **Branch**: `fix/vnext-issue-31-reboot-recovery`
- **Draft PR**: https://github.com/h104651/devspace-ultra/pull/32
- **Prior Reviewed HEAD**: `1710c6e37d6d7fb1f62ce52407ea4cd7bcffccdb`
- **Independent Review Reference**: https://github.com/h104651/devspace-ultra/pull/32#issuecomment-7470777545
- **Engineering Constraints Verified**:
  - PR #28 remains frozen.
  - PR #32 remains Draft.
  - `main` untouched.
  - Production Gateway, production Agent, tokens, ACLs, and Scheduled Tasks untouched.
  - No physical computer reboot performed (held pending independent review).

---

## 1. Defect-to-Fix Summary (F01–F04)

### F01 — Clean Shutdown & Restart Recovery (P0)

- **Original Defect**:
  1. `agent-daemon.js` wrote a `STOPPED` health record (`${deviceHash}.health.json`) and removed `control.json` and `daemon.lock`, while `recovery-transaction.js` treated `.health.json` as an unreconciled residual and failed closed (`PARTIAL_OR_UNRECONCILED_RESIDUALS`) whenever `daemon.lock` was absent.
  2. OS Shutdown Watcher (`WM_ENDSESSION`) and signal-triggered shutdowns did not remove the empty per-instance Windows IPC mailbox directory (`${deviceHash}.${instanceId}.ipc`), which only `ipc-control.js shutdown` removed on IPC stops.
  3. IPC and signal shutdown paths did not consistently propagate worker `clean` / `exitCode` into `cleanupAndExit`.
- **Implemented Fix**:
  - `vnext/scripts/windows/agent-daemon.js`:
    - Propagates exact worker `clean` status, `exitCode`, and shutdown trigger (`IPC_SHUTDOWN`, `OS_WM_ENDSESSION`, `SIGNAL_STOP`) into `cleanupAndExit`.
    - Forces `STOPPED_UNCLEAN` whenever worker `.lock` remains, `activeAgentPid !== null`, an uncommitted recovery journal exists, or the OS lifecycle guard was lost.
    - On verified clean stop (`phase === 'STOPPED'`), writes compact backward-compatible `version: 1` `health.json` (`<= 4096` bytes) embedding `cleanShutdown` v2 evidence (`schemaVersion: 2`, `verified: true`, `trigger`, `bootEpochFingerprint`, `daemonPid`, `daemonCreationFileTime`, `workerExitCode`, `lockReleased: true`, `mailboxCleaned`, `ipcEndpointName`, `stoppedAt`) **before** releasing `control.json`, `daemon.lock`, and the OS lifecycle guard.
    - Removes the verified empty per-instance mailbox directory during `OS_WM_ENDSESSION` / `SIGNAL_STOP` clean stops (never deleting non-empty mailboxes or mailboxes holding pending IPC shutdown responses).
  - `vnext/scripts/windows/recovery-transaction.js`:
    - Separates ownership/journal residuals (`daemon.lock`, `control.json`, worker `.lock`, `recovery-journal.json`) from historical `health.json` and empty matching mailboxes via `verifyCleanShutdownState`.
    - Never blindly ignores `health.json` or mailboxes: strictly fails closed on `STOPPED_UNCLEAN` (`PRIOR_STOP_UNCLEAN`), `FAIL_CLOSED` / `CIRCUIT_BREAKER`, `STARTING` / `WORKER_RUNNING` / `RESTART_BACKOFF` without `daemon.lock`, corrupt `cleanShutdown` evidence, live prior daemon PID/FILETIME, orphan mailboxes without clean stop, mismatched mailbox `instanceId`, or any non-empty mailbox (`NON_EMPTY_IPC_MAILBOX`).
    - Supports upgrading from cleanly stopped legacy v1 daemons (`version: 1`, `phase: 'STOPPED'`, `reason: 'OPERATOR_STOP'`, `workerPid: null`, `exitCode: null | 0`) and rolling back from v2 clean stops to legacy v1 daemons (compact `version: 1` `health.json`, zero residual locks, `monitor-agent-health.js` reports `EXPECTED_STOP`).
    - Gateway continues to enforce `UNRESOLVED_MUTATION_AUDIT_REQUIRED` on normal `AGENT_REGISTER`, so a clean stop record never lifts mutation quarantine.

### F02 — Atomic Recovery Lock Takeover & OS-Backed Exclusive Lifecycle Guard (P0)

- **Original Defect**:
  - `recovery-transaction.js` protected only absent `recovery.lock` creation with `O_EXCL` (`wx`); takeover of an existing dead `recovery.lock` used `atomicJson` (temp file + `renameSync`), which is not compare-and-swap and allowed concurrent daemons to overwrite each other.
- **Implemented Fix**:
  - `vnext/scripts/windows/shutdown-watcher.cs` (`--lifecycle-guard` mode) & `vnext/scripts/windows/lifecycle-guard.js`:
    - Introduces a unified **OS-backed Exclusive Lifecycle Guard** acquired at the start of **both** Normal Startup and Recovery Startup and held for the daemon's entire lifetime until clean shutdown release.
    - **Windows (primary)**: Native helper acquires a per-session kernel Named Mutex (`Local\DevSpaceUltra-Lifecycle-<scopeHash>`, zero privilege elevation) with non-blocking `WaitOne(0)` (handling `AbandonedMutexException` on prior hard crash) **plus** an exclusive `FileStream(..., FileShare.None)` on `${deviceHash}.lifecycle.guard` inside the ACL-verified private `controlDir`, bound to parent PID + 64-bit `creationFileTime` (`parentWatchThread` + stdin pipe EOF).
    - **Windows (absent-helper fallback)**: Built-in `powershell.exe` acquires the **exact same** `Local\` Named Mutex name and `FileShare.None` file handle so fallback and native-helper processes strictly serialize against each other. If a native helper binary IS present on disk and fails or is corrupted, acquisition **fails closed** (`LIFECYCLE_GUARD_HELPER_FAILED`) without silent fallback.
    - **Linux / POSIX (CI parity)**: Uses kernel `flock(2)` (`flock -E 10 -n` / `python3 fcntl.flock(LOCK_EX | LOCK_NB)`) on `${deviceHash}.lifecycle.guard` with stdin-EOF automatic kernel release on hard process death (`SIGKILL`).
  - `vnext/scripts/windows/recovery-transaction.js` & `vnext/scripts/windows/agent-daemon.js`:
    - Eliminates `atomicJson` rename-as-CAS for `recovery.lock` takeover. Under the exclusive OS lifecycle guard, dead `recovery.lock` takeover verifies dead holder PID/FILETIME, confirmed new boot (or valid non-terminal matching journal), exact raw byte match against the inspected lock, `unlinkSync`, and strict `O_EXCL` (`wx`) recreation.
    - Adds `assertRecoveryOwnership` verifying both `lifecycleGuard.isHeld()` and exact `recovery.lock` / `daemon.lock` ownership across Preflight (before/after), Journal creation, Archiving (before each move), Owner creation, Worker spawn, Ticket renewal, and Commit (before write & before archive rename).
    - Monitors `lifecycleGuard.onLost(...)` during runtime and fails closed immediately if the guard process dies unexpectedly.

### F03 — Gateway Recovery Authority Atomicity (P0)

- **Original Defect**:
  1. `gateway-durable-object.ts` inspected `this.ctx.storage.put.length <= 1` to guess multi-key atomicity, degraded to two separate `put(key, value)` writes, and silently returned when `storage.put` was absent.
  2. `AGENT_RECOVERY_COMMIT_ACK` did not re-verify live `sessionAuthority` after awaiting `withDeviceGate`, and cleared `recoveryCommitPending = false` even when the reservation was missing or mismatched.
  3. Resuming (`resume === true`) during `recoveryCommitPending` generated a new `sessionId` without atomically updating `consumedBySessionId` or checking commit fence expiry.
- **Implemented Fix**:
  - `vnext/src/cloudflare/gateway-durable-object.ts`:
    - Removes `storage.put.length` inspection, two-write fallback, and silent no-op returns. Requires real `ctx.storage.get` on hydration and `ctx.storage.put` on every authority/reservation write, failing closed (`DURABLE_AUTHORITY_PERSISTENCE_UNAVAILABLE` / HTTP 500 / WS 1011 `RECOVERY_PERSISTENCE_FAILED`) with complete in-memory rollback on failure.
    - Always invokes atomic multi-key `ctx.storage.put(entries)` for paired reservation + `sessionAuthority` persistence, serialized across concurrent devices via `withAuthorityPersistLock` so one device's persistence failure never leaks into another device's snapshot.
    - Persists atomically **before** evicting prior sockets or failing prior tasks.
    - Inside `AGENT_RECOVERY_COMMIT_ACK` (after awaiting `withDeviceGate`): re-verifies live `sessionAuthority`, active socket, revocation, and heartbeat health; strictly requires exact `deviceId`, `sessionId`, `recoveryEpoch`, existing `consumed_pending_commit` reservation matching `consumedBySessionId`, session `recoveryCommitPending === true`, and unexpired `commitFenceExpiresAt` (`RECOVERY_COMMIT_EXPIRED` closes 1008). Supports strict idempotent duplicate ACK only when already committed for the exact same session & epoch. Never clears `recoveryCommitPending` on missing, mismatched, or persistence-failed state.
    - On `resume` during `recoveryCommitPending`: strictly verifies unexpired `consumed_pending_commit` reservation and atomically updates `consumedBySessionId` + `sessionAuthority` together via `put(entries)`.
    - `TASK_CLAIM_POLL` blocks whenever `attachment.recoveryCommitPending` OR reservation is `consumed_pending_commit` for the session.
  - `vnext/src/gateway/connection-manager.ts` & `vnext/src/gateway/recovery-authority.ts`:
    - Full parity with Cloudflare DO for `FileRecoveryReservationStore.set` rollback, `AGENT_REGISTER` resume during pending commit, strict `AGENT_RECOVERY_COMMIT_ACK` validation, duplicate ACK idempotency, expired commit fence rejection, and `TASK_CLAIM_POLL` blocking.
  - Updated all 7 DO test fixture files (`connection-lifecycle-fencing.test.ts`, `multi-device-routing.test.ts`, `workers-runtime.test.ts`, `cold-start-storage-efficiency.test.ts`, `chat-swarm-browser-e2e.test.ts`, `mcp-insufficient-scope.test.ts`, `remote-task-wait-production.test.ts`) to implement the exact Cloudflare `DurableObjectStorage` atomic batch `put(entries)` contract.

### F04 — Release Provisioning & ARM64 Compatibility

- **Implemented Improvements**:
  - `vnext/scripts/windows/build-shutdown-watcher.ps1`:
    - Replaced `Get-FileHash` with built-in .NET `System.Security.Cryptography.SHA256` (eliminating PowerShell 5.1/7 `PSModulePath` incompatibility) and writes BOM-free UTF-8 manifests (`shutdown-watcher-<arch>.manifest.json`) recording `arch`, `binarySha256`, `sourceSha256`, `commit`, `platformFlag`, `compiler`, and `builtAt`.
    - Adds `-VerifyOnly` integrity verification checking both `sourceSha256` and `binarySha256`.
  - `vnext/scripts/windows/provision-native-helper.ps1`:
    - Official least-privilege helper provisioning & verification script: builds/verifies the architecture-matched native helper into `<ReleaseDir>\dist\windows`, validates manifest SHA-256 integrity, and verifies live `--probe-creation-filetime` output against OS `StartTime.ToFileTimeUtc()`. Never elevates privileges or loosens ACLs.
  - `vnext/scripts/windows/register-agent-task.ps1` & `vnext/package.json`:
    - `register-agent-task.ps1` invokes `provision-native-helper.ps1 -ReleaseDir $ctx.releaseDir -Arch auto` during installation/migration (with `-SkipNativeHelper` opt-out); `vnext/package.json` adds `build:windows-helper` and `build:windows-helper:all`.
  - `.github/workflows/vnext-ci.yml`:
    - Adds dedicated independent native Windows ARM64 CI job `verify-vnext-windows-arm64` (`runs-on: windows-11-arm`) alongside `verify-vnext-windows` (`windows-latest` x64) and `verify-vnext` (`ubuntu-latest`).

---

## 2. Native Helper Build & Integrity Evidence (`win32/arm64` Host)

- **Source File**: `vnext/scripts/windows/shutdown-watcher.cs`
- **Source SHA-256**: `6091087304a67cee615cb8f9f9096584cc7edceea1e5d839830f283073d000d4`
- **x64 Compiler**: `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe` (`/platform:x64`, `/optimize+`, `/target:winexe`)
- **ARM64 Compiler**: `C:\Windows\Microsoft.NET\FrameworkArm64\v4.0.30319\csc.exe` (`/platform:anycpu`, `/optimize+`, `/target:winexe`)
- **Verification Command**: `pwsh -NoProfile -File vnext/scripts/windows/provision-native-helper.ps1 -Arch all`
  - Built & manifest-verified both `shutdown-watcher-x64.exe` and `shutdown-watcher-arm64.exe` (`sourceSha256` + `binarySha256`).
  - Live host ARM64 execution probe confirmed exact OS 64-bit FILETIME match (`[PROVISION_OK]`).
  - Note: `.NET` PE timestamps vary per compilation; exact SHA-256 digests are emitted in `shutdown-watcher-<arch>.manifest.json` on every CI build and local provisioning run and validated via `-VerifyOnly` (including 1-byte tamper rejection test in F04).

---

## 3. Verification Results (Local Native `win32/arm64` + Remote CI)

### Local Native Windows ARM64 Verification (`win32/arm64`, Node `v22.23.2`, `RunLevel Limited`)

| Check | Command | Result | Details |
|---|---|---|---|
| TypeScript Build | `npm --prefix vnext run build` | **PASS** | 0 errors; `dist/` parity verified (`gateway-durable-object.js`, `connection-manager.js`, `recovery-authority.js`) |
| Windows PS1 Syntax | PowerShell Parser over `vnext/scripts/windows/*.ps1` | **PASS** | `PS1_SYNTAX_OK` (all scripts including `provision-native-helper.ps1`) |
| Native Helper Provisioning (`x64` + `arm64`) | `provision-native-helper.ps1 -Arch all` | **PASS** | Both architectures compiled, SHA-256 manifest verified, live ARM64 FILETIME probe matched |
| Cloudflare Wrangler Dry-Run | `npx --yes wrangler@4.129.0 deploy --dry-run` | **PASS** | `Total Upload: 531.61 KiB / gzip: 105.08 KiB` |
| Root Package Build + Tests + Pack | `npm run build && npm pack --dry-run` | **PASS** | `chat-swarm`, `browser-control`, `capability-runtime` all `ok: true`; tarball dry-run succeeded |
| Issue #29 Isolated Windows ARM64 Suite | `npx --no-install ts-node tests/run-issue29-windows-tests.ts` | **PASS (55/55)** | Unit `6/6`, Connection Lifecycle & Fencing `42/42`, Daemon Integration `7/7` (0 regressions) |
| Issue #31 + Phase 2F Isolated Windows ARM64 Suite | `npx --no-install ts-node tests/run-issue31-windows-tests.ts` | **PASS (24/24)** | Boot Unit `8/8`, Gateway DO+Node `7/7` (+3 F03 suites), Local+Shutdown+F01/F02/F04 `9/9` (+3 suites) |
| Cloudflare, Workflow Gate & Multi-Device Suites | `tests/cloudflare/*.test.ts`, `workflow-deployment-gate.test.ts`, `multi-device-routing.test.ts` | **PASS** | Workflow Gate `32/32`, Multi-Device `35/35`, all 5 Cloudflare suites `0` failures |

### New Phase 2F Regression Test Matrix

| Area | Test Coverage | Verified Behavior |
|---|---|---|
| **F01** | 3 consecutive Start/Stop rounds (IPC), Shutdown Watcher (`OS_WM_ENDSESSION`) stop+restart, empty mailbox cleanup, legacy v1 clean-stop upgrade, v2 clean-stop rollback (`EXPECTED_STOP` + `wx`), `STOPPED_UNCLEAN`, `WORKER_RUNNING` without owner, non-empty mailbox, unresolved stale mutation after clean stop | Clean stops restart reliably without manual cleanup; unsafe states and unresolved mutations strictly fail closed |
| **F02** | Real 3-process simultaneous normal startup race; real 3-process cross-boot dead `recovery.lock` takeover race; real 2-process same-boot dead `recovery.lock` rejection (lock preserved untouched); real `SIGKILL` hard process death at `AFTER_PREFLIGHT_VERIFIED`, `DURING_ARCHIVING_RESIDUALS`, `AFTER_SPAWNING_WORKER`, `BEFORE_COMMIT`, and `AFTER_COMMIT` with 2-process concurrent successor recovery | Strictly 1 winner in every authorized race; 0 double execution; 0 unauthorized takeover; auditable state preserved on hard kill; same-boot kill after commit fails closed |
| **F03** | DO atomic `put(entries)` with `put.length === 2` (proves no arity heuristic); missing `storage.put` / `storage.get` fail-closed; injected persistence failures on preflight, atomic batch register, and commit ACK with full rollback; old/superseded session ACK (`SESSION_FENCED`); wrong epoch/sessionId; missing reservation (pending never cleared); duplicate ACK idempotency; resume during `recoveryCommitPending`; expired `commitFenceExpiresAt`; concurrent multi-device recovery + DO cold start; full Node `GatewayServer` parity | Identical fail-closed atomicity and authority checks across Cloudflare DO and Node Gateway |
| **F04** | Absent helper safe `.NET Local\` Named Mutex fallback (still mutually exclusive); corrupted helper binary fails closed (`LIFECYCLE_GUARD_HELPER_FAILED`); `provision-native-helper.ps1` manifest SHA-256 + live FILETIME probe + 1-byte tamper detection via `-VerifyOnly` | Predictable, safe behavior when helper is absent or corrupted; zero privilege elevation or ACL relaxation |

---

## 4. Remaining Limitations & Operational Hold

- **Physical Host Reboot Canary**: Intentionally NOT executed during Phase 2F (per engineering constraints). Remains `PENDING_PHYSICAL_REBOOT` until independent review of Phase 2F passes and explicit approval is given.
- **Fast Startup (`BootType = 1`) / Hibernate (`BootType = 2`)**: Intentionally held fail-closed as designed.
- **Remote CI Status**: Pushed to Draft PR #32 (`fix/vnext-issue-31-reboot-recovery`) for independent verification of Root CI (9/9), Linux `verify-vnext`, Windows x64 `verify-vnext-windows`, and Windows ARM64 `verify-vnext-windows-arm64`.
