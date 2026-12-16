# WORK2 — Phase 8 Final Native Acceptance Report

- **Acceptance Branch**: `acceptance/phase8-ws2-native-2026-12-17`
- **Base Integration Branch**: `integration/phase8-final-reliability`
- **Base Delivery HEAD**: `2a97d54969952a0ae6f025981d438ca8c34e583b`
- **Base Code SHA**: `73d2d5ee3a427bd9bc2db54adb26803963d70c46`
- **Final Code SHA (N02 Fix)**: `de515f58540b556f2796f183d2b02666ef154905`
- **Host / Runtime**: Windows ARM64 (`Arm64`), Node.js `win32/arm64 v24.18.0`, Medium-IL isolated worktree (`C:\Users\testuser\.gemini\antigravity\brain\24267b20-5f46-4d5e-aefb-602ecaad1dac\scratch\ws2-phase8-acceptance`)
- **Formal Agent (`139c5b9`)**: Untouched & running (PIDs `16156`, `26932`, started `20261214162637`)

---

## N02 — Final Security Boundary Verification & Minimal Fixes

Both commit-timing boundaries reproduced deterministically on `73d2d5e` / `2a97d54` and were closed with minimal surgical fixes in `de515f58540b556f2796f183d2b02666ef154905`:

1. **N02-A — Admin Reconciliation (`gateway-durable-object.ts`)**:
   - **Reproduction**: When original block relied solely on `agent-pending-registration-v1` (with SQLite audit and KV uncertainty backfill absent), `put(...)` cleared both KV keys before `appendAuditLog` ran. When `appendAuditLog` failed and the DO reinitialized, the persistent block was lost (`isDurableStateUncertain` became `false`).
   - **Fix**: Persist the Durable Guard (`agent-durable-uncertainty-v1`) in KV before `appendAuditLog`, then commit `appendAuditLog`, and only after `appendAuditLog` succeeds execute the final `put(...)` clearing `agent-pending-registration-v1` and `agent-durable-uncertainty-v1` and updating in-memory maps.
   - **Verification**: `N02-A` test in `issue29-watchdog-lifecycle.test.ts` passes (`17 passed, 0 failed`).

2. **N02-B — Pending Registration Promise Barrier (`gateway-durable-object.ts`)**:
   - **Reproduction**: After `ws.serializeAttachment()` succeeded, `pendingRegistrationCommits.delete(...)` ran before `await persistPendingRegistrationCommits()`. During the Promise Barrier, `getActiveSession()` exposed the provisional session, `getConnectedAgents()` exposed capabilities, and `regEntry.closedDuringRegister = true` on rollback suppressed `ws.send(ERROR)` / `ws.close(1011)` on commit-clear failure.
   - **Fix**: Added provisional registration admission gate (`isProvisionalRegistration(deviceId, ws)` checking `pendingRegistrationCommits.has(deviceId) || inFlightRegistrations.has(ws)`) in `getActiveSession()` and `getConnectedAgents()`, deferred `this.pendingRegistrationCommits` replacement until after `put(...)` succeeds, and only set `regEntry.closedDuringRegister = true` on commit-clear failure when rollback itself fails (`!rollback.rolledBack`).
   - **Verification**: `N02-B` test in `issue29-watchdog-lifecycle.test.ts` passes (`17 passed, 0 failed`).

---

## N03 — Issue 31 Test 10A (5x Bounded Concurrency Verification)

- **Runs**: `5/5 PASSED` (`0` syntax errors, `0` fs errors, clean `OS_GRACEFUL_SHUTDOWN`).
- **Timings**: `tControl` = `2547ms–2606ms`, `tWorkerRunning` = `2548ms–2775ms` (all well within `15000ms`).
- **Raw Log (with Health JSON + Daemon/Worker logs)**: [04-n03-test10a-5x.log](vnext/validation-evidence/logs/phase8-ws2-final/04-n03-test10a-5x.log)
- Per N03, original WORK1 failure record is preserved and this item is closed without re-investigating F01.

---

## N04 — Concentrated WORK2 Native Acceptance (`de515f58540b556f2796f183d2b02666ef154905`)

| Check | Result | Raw Log |
| :--- | :--- | :--- |
| Windows ARM64 / Node ARM64 / Medium-IL / Formal Agent `139c5b9` | **PASS** (PIDs `16156`, `26932` untouched) | [00-env-and-official-agent.log](vnext/validation-evidence/logs/phase8-ws2-final/00-env-and-official-agent.log) |
| Root Build / `verify:ultra` / `npm pack --dry-run` | **PASS** (`BUILD_EXIT=0`, `PACK_EXIT=0`, 419 files / 3.2 MB) | [01-root-build-and-pack.log](vnext/validation-evidence/logs/phase8-ws2-final/01-root-build-and-pack.log) |
| `vnext` Build / `tsc --noEmit` / Dist Parity | **PASS** (`VNEXT_BUILD_EXIT=0`, `VNEXT_TSC_NOEMIT_EXIT=0`, `DIST_PARITY_DIFF_LINES=0`) | [02-vnext-build-and-dist-parity.log](vnext/validation-evidence/logs/phase8-ws2-final/02-vnext-build-and-dist-parity.log) |
| Full `vnext` `run-all-tests` (Issue29 / Issue31 / R06 / Windows Git Network E2E / Windows Large Artifact E2E / Phase 7 & 8 Security Gates) | **PASS** (`54/54` suites, `832/832` tests passed, `0` failed, `VNEXT_TEST_EXIT=0`) | [03-vnext-run-all-tests.log](vnext/validation-evidence/logs/phase8-ws2-final/03-vnext-run-all-tests.log) |

---

## N05 — Delivery Artifacts & Guardrails

- **Manifest**: [manifest.json](vnext/validation-evidence/logs/phase8-ws2-final/manifest.json)
- **N02 Diff Patch**: [05-n02-diff.patch](vnext/validation-evidence/logs/phase8-ws2-final/05-n02-diff.patch)
- **Guardrails Preserved**: `main`, PR #28 HEAD, WORK1/WORK2 frozen branches, formal Agent `139c5b9`, Cloudflare, OAuth, credentials, and CI were not modified or triggered.
