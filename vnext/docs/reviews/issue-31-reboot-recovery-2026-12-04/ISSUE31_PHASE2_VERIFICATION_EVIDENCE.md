# Issue #31 — Phase 2 Implementation & Verification Evidence

- **Repository**: `h104651/devspace-ultra`
- **Branch**: `fix/vnext-issue-31-reboot-recovery`
- **Frozen Base SHA**: `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`
- **Reviewed Research HEAD**: `4a1585d71a2587f44c310ea8c3479cee579c8734`
- **Production Impact**: Zero. `main`, PR #28, production Agent, Gateway, Tokens, ACLs, and Scheduled Tasks are completely untouched. No physical computer reboot performed.

---

## 1. Phase 2 Deliverables & Mandatory Corrections Mapping (C01–C06)

| Phase / Correction | Implemented Files | Key Guarantees |
|---|---|---|
| **Phase 2A — PoC & Baseline Evidence** | `poc/issue31-boot-identity-poc.js`, `poc/poc-output-sanitized.txt`, `poc/baseline-55-tests-sanitized.txt` | Original Boot Identity PoC committed; sanitized ARM64 PoC output (`6ebc9284...`, `183 ms`, exact 64-bit FILETIME) and 55-test Issue #29 baseline (`6 + 42 + 7 = 55 passed, 0 failed`) captured on `4a1585d`. |
| **Phase 2A — Boot & Process Identity (C01)** | `vnext/scripts/windows/windows-boot-identity.js`, `vnext/scripts/windows/service-common.ps1`, `vnext/src/cli/agent-cli.ts` | Validates single `<Event>` XML, exact Provider (`Microsoft-Windows-Kernel-General` 12, `Microsoft-Windows-Kernel-Boot` 27, `EventLog` 6005), `System` channel, bounded decimal `EventRecordID` (`1..2^64-1`), strict `BootType=0` & `BootMode=0` (rejecting empty/non-numeric values, Fast Startup `1`, Hibernate `2`), cross-provider timestamp/record-spread correlation, recomputed SHA-256 fingerprint, prior anchor continuity (`Kernel-General 12` + `EventLog 6005` + absence of `EventID=104` clear events), and exact 64-bit `FILETIME` strings (`^[1-9]\d{16,18}$`). Same `creationFileTime` or `INDETERMINATE` query is never classified as PID reuse. Schema v2 retains flat `daemonPid` / `agentPid` compatibility fields. |
| **Phase 2B — Gateway Recovery Authority (C02)** | `vnext/src/gateway/recovery-authority.ts`, `vnext/src/cloudflare/gateway-durable-object.ts`, `vnext/src/gateway/connection-manager.ts`, `vnext/src/gateway/server.ts`, `vnext/src/types/gateway.ts`, `vnext/src/gateway/connection-health-policy.ts` | Uses existing device `AGENT_TOKEN` only (no new admin credentials). Persists per-device `DeviceRecoveryReservation` (`recoveryEpoch`, `reserved` / `consumed_pending_commit` / `committed`) in DO storage and Node `FileRecoveryReservationStore`. Binds ticket to `deviceId`, `tokenId`, `tokenHash`, `previousInstanceId`, `newInstanceId`, `previousBootFingerprint`, `currentBootFingerprint`, `nonce`, strict 30s `expiresAt`, and bounded `fenceExpiresAt`. Per-device serialization (`withDeviceGate`) + zero-await synchronous re-check + atomic multi-key `ctx.storage.put(entries)` for reservation consumption and `sessionAuthority`. Competing `AGENT_REGISTER` and `TASK_CLAIM_POLL` strictly obey the recovery fence. Task polling blocked until `AGENT_RECOVERY_COMMIT_ACK` -> `AGENT_RECOVERY_COMMITTED`. Cold-start DO loads persisted local tasks to quarantine `stale`, uncertain `failed`, and dispatched `cancelled` side-effect tasks while preserving non-dispatched historical cancelled tasks (verified against WS2 `task-8bc7209310811176` shape). Narrow single-task/exact-attempt audited admin reconciliation endpoint (`POST /api/admin/tasks/:taskId/acknowledge-stale`) rejects `AGENT_TOKEN` and `MASTER_SECRET`. Issue #29 healthy reconnects and legacy clean agents remain unaffected. |
| **Phase 2C — Local Recovery Transaction (C03 & C04)** | `vnext/scripts/windows/recovery-transaction.js`, `vnext/scripts/windows/agent-daemon.js`, `vnext/src/local-agent/client.ts`, `vnext/scripts/windows/ipc-security.js`, `vnext/scripts/windows/ipc-private-acl.ps1`, `vnext/scripts/windows/ipc-control.js`, `vnext/scripts/windows/monitor-agent-health.js`, `vnext/scripts/windows/start-agent.ps1`, `vnext/scripts/windows/check-status.ps1` | Single exclusive `.recovery.lock` (`O_EXCL`) lifecycle gate unifying normal startup, cross-boot recovery, and interrupted journal resume. Strict ACL verification without mutating existing ACLs. Same-volume `renameSync` archival into protected Audit Backup (`EXDEV` fails closed). Rejects unknown `.tmp`, non-empty `.ipc` mailbox, legacy v1, corrupt JSON, same-boot residuals. Durable `fsync`-backed `.recovery-journal.json` retains `recoveryRequired: true` across crashes even after old locks are moved; never falls through to normal startup or bypasses Gateway. Old owner's `.health.json` is never overwritten; separate `.recovery-diagnostic.json` written. `.session-recovery.json` cooldown budget (`60/120/300s`) is preserved untouched; persisted cooldown delay informs `fenceExpiresAt` while short-lived 30s registration ticket renews right before WS connect (capped at 3 renewals). Gateway transient unavailability uses a monotonic timer (max 120s), retrying only transient network / 5xx / 429 / `ACTIVE_SESSION_EXISTS` without moving locks; explicit security denials terminate immediately. `start-agent.ps1`, `ipc-control.js`, `check-status.ps1`, and `monitor-agent-health.js` surface `RECOVERY_PENDING_GATEWAY` vs `FAIL_CLOSED`. |
| **Phase 2D — Native Windows Shutdown Watcher (C05)** | `vnext/scripts/windows/shutdown-watcher.cs`, `vnext/scripts/windows/build-shutdown-watcher.ps1`, `vnext/scripts/windows/shutdown-watcher.js` | Reproducibly built lightweight `.NET` Win32 hidden-window helper (`csc.exe`, zero elevation, no Windows Service, reuses existing Scheduled Task & daemon architecture). Measured WorkingSet64: **`42.35 MB` (ARM64) / `43.86 MB` (x64)** vs `93.91 MB` resident PowerShell prototype. `WM_QUERYENDSESSION` responds `TRUE` immediately; actual drain triggers only on `WM_ENDSESSION(TRUE)` with bounded timeout (`<= 4000ms`); cancelled shutdown (`WM_ENDSESSION(FALSE)`) keeps agent running; verifies parent & watcher PID + 64-bit `creationFileTime` + executable path + random nonce over private stdio IPC; drain timeout retains worker `.lock` and records `STOPPED_UNCLEAN`. |

---

## 2. Automated Verification Results (Executed Locally on Native `win32/arm64`)

- **Host**: Windows 11 `win32/arm64`, Node `v22.23.2`, non-elevated `RunLevel Limited`
- **PowerShell Syntax Check (`scripts/windows/*.ps1`)**: `PASS`
- **TypeScript Build (`npm run build`) & `dist/` Parity**: `PASS`
- **Native Shutdown Watcher Build (`build-shutdown-watcher.ps1 -Arch all`)**: `PASS` (`x64` + `arm64`)
- **Cloudflare Workers Dry-Run (`npx --yes wrangler@4.129.0 deploy --dry-run`)**: `PASS` (`524.98 KiB / gzip: 104.28 KiB`)
- **Isolated Issue #31 Windows Suite (`tests/run-issue31-windows-tests.ts`)**: `17 passed, 0 failed` (`Unit: 8/8`, `Gateway DO+Node: 4/4`, `Local+Shutdown: 5/5`)
- **Full Automated Test Suite (`npm test`)**: **`665 passed, 0 failed`** (includes all 55 Issue #29 regression tests, all Cloudflare DO/OAuth/MCP/security suites, and all 17 Issue #31 suites)

---

## 3. Acceptance Matrix Status (Strict Evidence Discipline)

| Gate | Description | Isolated / CI Verification | Physical Host Acceptance |
|---|---|---|---|
| **A-01** | Normal Windows Restart Auto-Recovery | **PASS (Isolated Sim + Native Win32)** | `PENDING_PHYSICAL_REBOOT` |
| **A-02** | Shutdown & Power-On Auto-Recovery | **PASS (Isolated Sim)** | `PENDING_PHYSICAL_REBOOT` |
| **A-03** | Windows Update Restart | **PASS (Protocol Sim)** | `PENDING_PHYSICAL_REBOOT` |
| **A-04** | Abrupt Power Loss Safe Recovery | **PASS (Isolated Fault Sim)** | `PENDING_PHYSICAL_REBOOT` |
| **A-05** | Sleep / Hibernate (`BootType=2`) Resume Rejection | **PASS (Unit + Isolated Sim)** | `PENDING_PHYSICAL_REBOOT` |
| **A-06** | Same-Boot Duplicate Startup Rejection | **PASS (Native Win32 + Issue #29)** | `PENDING_PHYSICAL_REBOOT` |
| **A-07** | PID Reuse Detection (64-bit FILETIME) | **PASS (Unit + Native Win32 Integration)** | Verified in isolated native test |
| **A-08** | Legacy v1 Ownership Record Rejection | **PASS (Isolated Integration)** | Verified in isolated native test |
| **A-09** | Corrupt / Truncated / Partial Records Rejection | **PASS (Isolated Integration)** | Verified in isolated native test |
| **A-10** | ACL Anomaly Rejection | **PASS (Native Win32 ACL + Issue #29)** | Verified in isolated native test |
| **A-11** | In-Flight / Stale / Uncertain Mutation Quarantine + Admin Reconciliation | **PASS (DO Cold Start + Node Parity)** | `PENDING_OPERATOR_REVIEW` |
| **A-12** | Gateway Unreachable Monotonic Wait (120s) & Security Deny | **PASS (Isolated Integration)** | Verified in isolated native test |
| **A-13** | Concurrent Startup & Gateway Race Condition + Ticket Replay / Expiry | **PASS (DO + Node + Native Win32)** | Verified in isolated native test |
| **A-14** | Interrupted Recovery Journal Across All 4 Stages | **PASS (Isolated Crash-Injection E2E)** | Verified in isolated native test |
| **A-15** | Session Recovery Budget Preservation & Cooldown Fence | **PASS (DO + Node + Native Win32)** | Verified in isolated native test |
| **A-16** | Native Windows Shutdown Watcher (`WM_QUERYENDSESSION`, Cancel, Drain, Timeout) | **PASS (Native Win32 Window Message E2E)** | `PENDING_PHYSICAL_REBOOT` |
| **A-17** | Issue #29 Full Regression + `npm test` + `dist/` Parity + x64/ARM64 CI | **PASS (ARM64 665/665; x64 CI pending PR run)** | `PENDING_CI_VERIFICATION` |
| **HOLD** | Fast Startup (`BootType = 1`) | **PASS (Verified Fail-Closed)** | `HELD_FAIL_CLOSED` |
