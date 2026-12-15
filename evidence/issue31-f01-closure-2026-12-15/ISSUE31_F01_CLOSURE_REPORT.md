# Issue #31 `Test6-F01` Final Targeted Reliability Closure (`WORK2`)

- **Repository**: `h104651/devspace-ultra`
- **Original Base Candidate SHA**: `b7f676ce26374dfba64e978650f26926fa7b2d70`
- **Final Closure Base SHA**: `139002b7e57314f0115d439592891b44e1e42912`
- **Delivery Branch**: `fix/issue31-ipc-control-publish-contention`
- **Initial Fix Commit**: `836d83a` (`fix(vnext): bound Windows atomicJson rename contention retry for IPC control publish [skip ci]`)
- **Final Scope Closure Commit**: `30cab79f83fffe8cd2c9c73e5bca919de53b2734` (`fix(vnext): scope Windows atomicJson rename retry to opt-in control/owner publish [skip ci]`)
- **Host Environment**: `Windows 11 Pro` (`win32/arm64`, `Node.js v24.18.0`, Medium-IL isolated worktrees)
- **Untouched Production Agent**: `139c5b90b319e9a3e048fd2c83e7b217375717e9` (`DevSpaceUltra_LocalAgent`)

---

## 1. F01-01 — Exact Root Cause Confirmation (Accepted)

### 1.1 Initial Failure Analysis (`b7f676ce`)
In W2-06's initial run of `run-issue31-windows-tests.ts` (`33/34`, exit `1`; baseline evidence `ws2-r06-r3-issue31-windows-tests-2026-12-14.log` on `evidence/ws2-recovery-acceptance-2026-12-14`), `Test6-F01` Part B failed at `issue31-local-recovery-and-shutdown.test.ts:929` (`Shutdown watcher clean stop must remove empty mailbox`).
The daemon log established that:
1. `writeControlFile()` succeeded at mailbox initialization (`10:01:16.614Z`) and worker spawn (`10:01:16.841Z`).
2. `[DAEMON] Lock ownership confirmed` never printed.
3. `[DAEMON][FAIL_CLOSED] IPC_CONTROL_PUBLISH_FAILURE` fired at `10:01:17.422Z` — 4 ms before `[DAEMON][OS_SHUTDOWN]` (`10:01:17.426Z`).
4. `failClosed()` called `cleanupAndExit(0, 'FAIL_CLOSED', 'IPC_CONTROL_PUBLISH_FAILURE', ...)`, setting `exiting = true` before `OS_SHUTDOWN` could invoke `tryCleanOwnEmptyMailbox()`.

### 1.2 Isolated Sanitized Reproduction on `b7f676ce` (`r06-verify`)
Running `Test6-F01` Part B on unmodified `b7f676ce` with a concurrent read-only `fs.readFileSync(controlPath, 'utf8')` reader and sanitized `NODE_OPTIONS` preload instrumentation reproduced `FAIL_CLOSED / IPC_CONTROL_PUBLISH_FAILURE` in **4/5 runs** (`evidence/raw-logs/f01-diag-repro-2026-12-15.log`, `evidence/raw-logs/f01-diag-repro-errors-2026-12-15.jsonl`):
- **Exception Code**: `EPERM`
- **errno**: `-4048`
- **syscall**: `rename`
- **Operation Stage**: `fs.renameSync` -> `ipc-security.atomicJson` -> `agent-daemon.writeControlFile` (`targetKind: "control.json"`)
- **Owner Record Verification**: Not the trigger in single-instance runs; `ownerRecord` matched on disk, whereas `fs.renameSync(temp, target)` failed on Windows NTFS when replacing an existing target file held open concurrently by a legitimate read-only opener (`fs.readFileSync` in `Test6-F01` line 923, or `ipc-control.js` / `monitor-agent-health.js` / OS file scanner in production).
- **`updateOwnerWorkerProcess()`**: Shares the exact same `atomicJson(ownerPath, ...)` -> `fs.renameSync(temp, ownerPath)` path and is equally exposed when `ipc-control.js` / `monitor-agent-health.js` reads `daemon.lock` concurrently.

---

## 2. F01-02 — Minimal Opt-In Fix & Final Scope Closure

Modified only:
- `vnext/scripts/windows/ipc-security.js`
- `vnext/scripts/windows/agent-daemon.js`

### Fix Mechanics & Preserved Invariants
1. **Explicit Opt-In Scope (`atomicJson` Default Unchanged)**:
   - `atomicJson(target, value, options)` defaults to the original single `fs.renameSync(temp, target)` behavior with **zero retries**.
   - Only `writeControlFile()` and `updateOwnerWorkerProcess()` in `agent-daemon.js` opt in via `{ windowsRenameRetry: true, beforeRenameAttempt: assertControlPublishAuthorized }`.
   - Enabling `windowsRenameRetry: true` without a `beforeRenameAttempt` callback fails fast immediately with `IPC_RETRY_GUARD_REQUIRED` before writing a temp file.
   - All other `atomicJson()` callers — Recovery Journal (`recovery-transaction.js`), Recovery Diagnostic (`recovery-transaction.js`), Health Record (`agent-daemon.js:writeHealth`, `monitor-agent-health.js`), IPC Mailbox (`ipc-security.js:sendMailboxRequest`, `agent-daemon.js` mailbox response), and `session-recovery-budget.js` — retain original single-rename semantics.
2. **Bounded Windows Sharing-Contention Retry (`ipc-security.js`)**:
   - `renameWithBoundedWindowsRetry(temp, target, options)` retries **only** when `process.platform === 'win32'`, `err.syscall === 'rename'`, and `err.code` is in `{'EPERM', 'EBUSY', 'EACCES'}`.
   - Strict scheduling bounds: max **6 retries** (`[10, 20, 30, 50, 75, 100]` ms) and a **350 ms** retry scheduling budget measured with monotonic `performance.now()` (caller overrides clamped to `<= 6` attempts / `<= 100` ms per step / `<= 350` ms total).
   - **Budget Re-Check & Syscall Boundary**: The `performance.now()` retry budget is checked before sleeping **and re-checked after sleeping and guard/target validation immediately before the next rename attempt**. This strictly bounds retry scheduling/budget; it does **not** preempt or force synchronous OS syscalls (`fs.renameSync`, `fs.lstatSync`, callback `fs.readFileSync`) to complete within 350 ms.
   - Non-transient errors (`EXDEV`, `ENOENT`, `openSync` ACL failures, etc.) fail immediately on attempt 0 without retry.
   - `finally { fs.unlinkSync(temp); }` cleans up `.tmp` files on both success and failure.
3. **Atomic Publish Preserved**:
   - Continues to write to an exclusive `'wx'` temp file + `fsync` + `close` + `fs.renameSync(temp, target)`. Never deletes `target` before `rename` and never falls back to non-atomic `writeFileSync(target)`.
4. **Pre-Initial-Rename & Pre-Retry Ownership, Lifecycle Guard, and Target Safety Checks**:
   - `beforeRenameAttempt()` (`assertControlPublishAuthorized()`) and `assertSafeAtomicTarget(target)` execute **before the initial `rename`**, **before retry sleep** (aborting immediately without sleeping if invalid), and **after sleep immediately before every retry `rename`**.
   - `assertControlPublishAuthorized()` verifies `lifecycleGuard.isHeld()`, `fs.lstatSync(ownerPath)` regular-file/non-symlink state, and exact `fs.readFileSync(ownerPath, 'utf8') === ownerRecord` match. Any failure aborts immediately with zero retries and zero overwrites.
   - `assertSafeAtomicTarget(target)` uses `fs.lstatSync(target)` to reject symlinks, directory junctions, and non-regular files (`stat.isSymbolicLink() || !stat.isFile()`) with `IPC_FILE_INVALID`. Note: `lstatSync` checks symlink/junction/non-regular file status and is **not** claimed to cover all Windows reparse point types.
   - `updateOwnerWorkerProcess()` additionally verifies the reloaded `ownerPath` matches `JSON.stringify(nextOwnerObj)` before updating in-memory `ownerRecord`.
5. **Sanitized Fail-Closed Diagnostics**:
   - Persistent publish failures log `[DAEMON][CONTROL_PUBLISH_ERROR] code=... errno=... syscall=...` (or safe token `LIFECYCLE_GUARD_LOST` / `IPC_FILE_INVALID` / `IPC_RETRY_GUARD_REQUIRED` / `IPC owner record changed`) with zero secrets, tokens, or file paths, and transition to `failClosed('IPC_CONTROL_PUBLISH_FAILURE')`.

---

## 3. F01-03 — Verification Results

### 3.1 Final Scope Closure Targeted Acceptance (on `30cab79`)

| Check | Scope | Result | Evidence Log |
|---|---|---|---|
| **Node Syntax Check** | `node --check` on `ipc-security.js` & `agent-daemon.js` | **PASS (exit `0` / `0`)** | [`f01-final-closure-node-check-2026-12-15.log`](../raw-logs/f01-final-closure-node-check-2026-12-15.log) |
| **Issue #31 Unit (`issue31-boot-recovery.test.ts`)** | Original 8 + Unit 9 (default `atomicJson` no-retry, `IPC_RETRY_GUARD_REQUIRED`, opt-in transient retry, pre-initial & post-failure ownership/guard abort without overwrite, sleep-time guard abort, monotonic `performance.now()` post-wait/validation budget cap, `lstatSync` junction reject pre-initial & post-failure, non-transient fail-fast, `attrib +R` & `icacls /deny` fail-closed, caller opt-in scope audit) | **PASS (`9/9`, exit `0`)** | [`f01-final-closure-issue31-windows-tests-2026-12-15.log`](../raw-logs/f01-final-closure-issue31-windows-tests-2026-12-15.log) |
| **Issue #31 Windows Tests (`run-issue31-windows-tests.ts`)** | BootRecovery (`9/9`) + GatewayRecovery (`7/7`) + LocalRecovery (`10/10`, incl. `Test6-F01` & `10A`/`10B`/`10C`) + R06 (`10/10`) | **PASS (`36/36`, exit `0`)** | [`f01-final-closure-issue31-windows-tests-2026-12-15.log`](../raw-logs/f01-final-closure-issue31-windows-tests-2026-12-15.log) |
| **R06 Windows Tests (`run-r06-windows-tests.ts`)** | WindowsServiceStandardization (`6/6`) + BootRecovery (`9/9`) + R06 (`10/10`) | **PASS (`25/25`, exit `0`)** | [`f01-final-closure-r06-windows-tests-2026-12-15.log`](../raw-logs/f01-final-closure-r06-windows-tests-2026-12-15.log) |

### 3.2 Prior Round-1 Accepted Baselines (from `836d83a` / `139002b`)
Per final closure scope, full 815-test regression was not re-run here and is deferred until `WORK1` Issue29 merge. Prior Round-1 evidence remains archived in `evidence/raw-logs/`:
- Isolated `b7f676ce` root-cause reproduction: `4/5` (`f01-diag-repro-2026-12-15.log`, `f01-diag-repro-errors-2026-12-15.jsonl`)
- Round-1 20x repeat contention test: `20/20` (`f01-repeat-20x-after-fix-2026-12-15.jsonl`)
- Round-1 Issue #29 (`57/57`), Issue #31 (`36/36`), R06 (`25/25`), Full Suite (`53/53` suites, `815/815`), and root/vnext build & pack checks (`f01-issue29-windows-tests-2026-12-15.log`, `f01-issue31-windows-tests-2026-12-15.log`, `f01-r06-windows-tests-2026-12-15.log`, `f01-run-all-tests-2026-12-15.log`, `f01-root-build-and-pack-2026-12-15.log`, `f01-vnext-build-2026-12-15.log`).

---

## 4. Guardrails Compliance

- Final closure branched strictly from `139002b7e57314f0115d439592891b44e1e42912` on `fix/issue31-ipc-control-publish-contention` (originally branched from `b7f676ce26374dfba64e978650f26926fa7b2d70`).
- `main`, PR #28 HEAD, `fix/vnext-recovery-deployment-preflight`, formal Agent `139c5b9` (`DevSpaceUltra_LocalAgent`), Cloudflare Workers, OAuth scope, credentials, and MCP permissions remain untouched.
- No CI triggered (`[skip ci]`), no Windows reboot performed, and no new research items added.
- Verified `0` leftover `dsu-*` directories under `C:\Users\testuser` and `DevSpaceUltra_LocalAgent` running normally in Windows Task Scheduler.
