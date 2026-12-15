# Issue #31 `Test6-F01` Final Targeted Reliability Closure (`WORK2`)

- **Repository**: `h104651/devspace-ultra`
- **Base Candidate SHA**: `b7f676ce26374dfba64e978650f26926fa7b2d70`
- **Delivery Branch**: `fix/issue31-ipc-control-publish-contention`
- **Code/Test Fix Commit**: `836d83a` (`fix(vnext): bound Windows atomicJson rename contention retry for IPC control publish [skip ci]`)
- **Host Environment**: `Windows 11 Pro` (`win32/arm64`, `Node.js v24.18.0`, Medium-IL isolated worktrees)
- **Untouched Production Agent**: `139c5b90b319e9a3e048fd2c83e7b217375717e9` (`DevSpaceUltra_LocalAgent`)

---

## 1. F01-01 — Exact Root Cause Confirmation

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

## 2. F01-02 — Minimal Safe Fix

Modified only:
- `vnext/scripts/windows/ipc-security.js`
- `vnext/scripts/windows/agent-daemon.js`

### Fix Mechanics & Preserved Invariants
1. **Bounded Windows Sharing-Contention Retry (`ipc-security.js`)**:
   - `renameWithBoundedWindowsRetry(temp, target, options)` retries **only** when `process.platform === 'win32'`, `err.syscall === 'rename'`, and `err.code` is in `{'EPERM', 'EBUSY', 'EACCES'}`.
   - Strict upper bounds: max **6 retries** (`[10, 20, 30, 50, 75, 100]` ms) and max **350 ms** total wall-clock cap (even if caller overrides are passed, values are clamped to `<= 6` attempts / `<= 350` ms).
   - Non-transient errors (`EXDEV`, `ENOENT`, `openSync` ACL failures, etc.) fail immediately on attempt 0 without retry.
   - `finally { fs.unlinkSync(temp); }` cleans up `.tmp` files on both success and failure.
2. **Atomic Publish Preserved**:
   - Continues to write to an exclusive `'wx'` temp file + `fsync` + `close` + `fs.renameSync(temp, target)`. Never deletes `target` before `rename` and never falls back to non-atomic `writeFileSync(target)`.
3. **Reparse Point / Regular-File Guard**:
   - `assertSafeAtomicTarget(target)` calls `fs.lstatSync(target)` before attempt 0 and before every retry, rejecting symlinks/reparse points and non-regular files immediately with `IPC_FILE_INVALID` (no retry).
4. **Owner Identity & Lifecycle Guard (`agent-daemon.js`)**:
   - `assertControlPublishAuthorized()` verifies both `lifecycleGuard.isHeld()` and `fs.readFileSync(ownerPath, 'utf8') === ownerRecord` before initial publish **and** via `beforeRetry` before/after every retry sleep.
   - Any owner mismatch (`IPC owner record changed`) or lifecycle loss (`LIFECYCLE_GUARD_LOST`) aborts immediately without overwriting another instance's control/owner file.
   - `updateOwnerWorkerProcess()` additionally verifies the reloaded `ownerPath` matches `JSON.stringify(nextOwnerObj)` before updating in-memory `ownerRecord`.
5. **Sanitized Fail-Closed Diagnostics**:
   - Persistent publish failures log `[DAEMON][CONTROL_PUBLISH_ERROR] code=... errno=... syscall=...` (or safe token `LIFECYCLE_GUARD_LOST` / `IPC_FILE_INVALID` / `IPC owner record changed`) with zero secrets, tokens, or file paths, and transition to `failClosed('IPC_CONTROL_PUBLISH_FAILURE')`.
6. **Recovery Journal Safety**:
   - `recovery-transaction.js` callers retain synchronous atomic semantics and fail-closed ownership/ACL invariants.

---

## 3. F01-03 — Verification Results

| Check | Scope | Result | Evidence Log |
|---|---|---|---|
| **Issue #31 Unit (`issue31-boot-recovery.test.ts`)** | Original 8 + Unit 9 (`atomicJson` bounded retry, non-transient fail-fast, retry exhaustion, `beforeRetry` abort, junction reject, `attrib +R` & `icacls /deny` fail-closed) | **PASS (`9/9`, exit `0`)** | [`f01-issue31-windows-tests-2026-12-15.log`](../raw-logs/f01-issue31-windows-tests-2026-12-15.log) |
| **Issue #31 Local Recovery & Shutdown (`issue31-local-recovery-and-shutdown.test.ts`)** | Original 9 (incl. `Test6-F01`) + Test 10 (`10A` concurrent reader, `10B` owner mismatch, `10C` `attrib +R` persistent `EPERM` fail-closed) | **PASS (`10/10`, exit `0`)** | [`f01-issue31-windows-tests-2026-12-15.log`](../raw-logs/f01-issue31-windows-tests-2026-12-15.log) |
| **F01 20x Repeat Validation Under Contention** | 20 consecutive `Test6-F01` Part B + concurrent `control.json` / `daemon.lock` reader runs | **PASS (`20/20`, exit `0`, `0` JSON `SyntaxError`s)** | [`f01-repeat-20x-after-fix-2026-12-15.jsonl`](../raw-logs/f01-repeat-20x-after-fix-2026-12-15.jsonl) |
| **Issue #29 Windows Tests (`run-issue29-windows-tests.ts`)** | All Issue #29 suites | **PASS (`57/57`, exit `0`)** | [`f01-issue29-windows-tests-2026-12-15.log`](../raw-logs/f01-issue29-windows-tests-2026-12-15.log) |
| **Issue #31 Windows Tests (`run-issue31-windows-tests.ts`)** | BootRecovery (`9/9`) + GatewayRecovery (`7/7`) + LocalRecovery (`10/10`) + R06 (`10/10`) | **PASS (`36/36`, exit `0`)** | [`f01-issue31-windows-tests-2026-12-15.log`](../raw-logs/f01-issue31-windows-tests-2026-12-15.log) |
| **R06 Windows Tests (`run-r06-windows-tests.ts`)** | All R06 suites | **PASS (`25/25`, exit `0`)** | [`f01-r06-windows-tests-2026-12-15.log`](../raw-logs/f01-r06-windows-tests-2026-12-15.log) |
| **Full Suite (`run-all-tests.ts`)** | All 53 suites | **PASS (`53/53` suites, `815/815` tests, exit `0`)** | [`f01-run-all-tests-2026-12-15.log`](../raw-logs/f01-run-all-tests-2026-12-15.log) |
| **Root Build / Pack & vNext Build / Dist Parity** | `npm run build`, `npm pack --dry-run`, `vnext` `tsc`, `git diff --ignore-cr-at-eol -- vnext/dist` | **PASS (`0` / `0` / `0` / `0`)** | [`f01-root-build-and-pack-2026-12-15.log`](../raw-logs/f01-root-build-and-pack-2026-12-15.log) / [`f01-vnext-build-2026-12-15.log`](../raw-logs/f01-vnext-build-2026-12-15.log) |

---

## 4. Guardrails Compliance

- Branched strictly from `b7f676ce26374dfba64e978650f26926fa7b2d70` onto `fix/issue31-ipc-control-publish-contention`.
- `main`, PR #28 HEAD, `fix/vnext-recovery-deployment-preflight`, formal Agent `139c5b9`, Cloudflare Workers, OAuth scope, and MCP permissions remain untouched.
- No CI triggered (`[skip ci]`), no Windows reboot performed, and R06 was not re-designed.
- Verified `0` leftover `dsu-*` directories under `C:\Users\testuser` and only `DevSpaceUltra_LocalAgent` in Windows Task Scheduler.
