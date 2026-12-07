# Issue #31 — Acceptance Matrix (`ISSUE31_ACCEPTANCE_MATRIX.md`)

- **Repository**: `h104651/devspace-ultra`
- **Frozen Base SHA**: `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`
- **Engineering Branch**: `fix/vnext-issue-31-reboot-recovery`
- **Status Rule**: Research hypotheses and unimplemented items are explicitly marked `NOT_IMPLEMENTED` / `PENDING_PHASE2` (never marked `PASS`).

---

## 1. Phase 1 Baseline Verification (Executed on Frozen Base `df8152f`)

| Check ID | Description | Environment | Observed Output | Status |
|---|---|---|---|---|
| **B-01** | RCA Evidence Commit `81ca4c3` sanitized & pushed to `origin/evidence/ws1-post-reboot-recovery-2026-12-04` | Local Git / GitHub | `81ca4c34fab447537a8e0fda4f272e310f53b083` verified clean (secrets/paths redacted) and pushed | **VERIFIED** |
| **B-02** | Issue #29 Isolated Windows Verification Suite (`tests/run-issue29-windows-tests.ts`) | `Workstation-1` (`win32/arm64`, `Node v22.23.2`, clean `npm ci`) | Unit `6/6`, Fencing `42/42`, Daemon Integration `7/7` -> Total `55 passed, 0 failed` | **VERIFIED** |
| **B-03** | Isolated Boot Identity & Process Creation Identity PoC (`issue31-boot-identity-poc.js`) | `Workstation-1` (`win32/arm64`, Windows 11 Build `28000`) | `155 ms`, stable fingerprint, exact 64-bit `FILETIME` match with `GetProcessTimes` | **VERIFIED (PoC)** |

---

## 2. Phase 2 & Production Acceptance Matrix (17 Required Gates)

| ID | Scenario / Gate | Precondition | Expected Local Result | Expected Gateway Result | Verification Tier | Current Status |
|---|---|---|---|---|---|---|
| **A-01** | **Normal Windows Restart Auto-Recovery** | v2 records from boot $N$; clean Gateway state; OS restarts ($N \to N+1$) | Layer-1 drains if possible; if residuals remain, Layer-2 archives to ACL backup, writes journal `COMMITTED`, restores 1 daemon + 1 worker | Preflight admits + issues 1-use ticket; `AGENT_REGISTER` consumes ticket; 1 live session + `HEARTBEAT_ACK` | Unit + Isolated Sim + Physical WS1 Reboot | `NOT_IMPLEMENTED` |
| **A-02** | **Shutdown & Power-On Auto-Recovery** | v2 records from boot $N$; full shutdown (`HiberbootEnabled=0`) + power on | New `Kernel-General` `12` `EventRecordID`; residuals archived; healthy restart | Single authenticated live session restored | Isolated Sim + Physical Windows Test | `NOT_IMPLEMENTED` |
| **A-03** | **Windows Update Restart** | Multi-phase restart / forced termination / ARSO logon | `EventRecordID` advances across update reboots; residuals archived; recovers cleanly | Single live session; queued read-only tasks execute | Physical / Operator-Coordinated | `NOT_IMPLEMENTED` |
| **A-04** | **Abrupt Power Loss Safe Recovery** | Dirty power cut (`Kernel-Power` `41`, `EventLog` `6008`), zero clean shutdown | If no in-flight mutation, archives residuals (including partial `.tmp`) & recovers | No uncertain mutation replayed; queued read-only tasks proceed | Isolated Fault Sim + Physical Test | `NOT_IMPLEMENTED` |
| **A-05** | **Sleep / Hibernate / Resume (`BootType=2`)** | Same boot $N$; PC sleeps (`S3`/`S0ix`) or hibernates (`S4`) and resumes | `Kernel-General` `12` `EventRecordID` unchanged (`cur === prev`); competing start **FAILS CLOSED**; running worker reconnects via `client.ts` | No session eviction; no lock deletion | Unit + Isolated Sim + Physical Sleep/Resume | `NOT_IMPLEMENTED` |
| **A-06** | **Same-Boot Duplicate Startup Rejection** | Same boot $N$; daemon/worker alive (or crashed same boot) | `curBoot === prevBoot` &/or `SAME_PROCESS_STILL_ALIVE` -> exits `0` fail-closed; live worker untouched | Incumbent session uninterrupted | Hosted x64 + ARM64 Integration | `NOT_IMPLEMENTED` |
| **A-07** | **PID Reuse Detection** | Residual v2 records with `pid=P, creationFileTime=T1`; unrelated OS process now holds `pid=P` with `T2 != T1` | Classified `PID_REUSED_BY_UNRELATED_PROCESS`; unrelated process **never killed**; cross-boot recovery proceeds safely (or same-boot fails closed) | Normal ticketed admission | Hosted x64 + ARM64 Integration | `NOT_IMPLEMENTED` |
| **A-08** | **Legacy v1 Ownership Record Rejection** | Pre-Issue-31 `.daemon.lock` / `.control.json` without `bootIdentity` / `creationFileTime` | Rejected as `LEGACY_RECORD_UNVERIFIABLE`; exits `0`; records untouched | No `AGENT_REGISTER` attempt | Hosted x64 + ARM64 Unit/Integration | `NOT_IMPLEMENTED` |
| **A-09** | **Corrupt / Truncated / Partial Records Rejection** | Truncated JSON or malformed `bootIdentity` in `.daemon.lock` / `.control.json` / `.recovery-journal.json` | Fails closed (`CORRUPT_OWNERSHIP_RECORD`); exits `0`; zero auto-deletion | No `AGENT_REGISTER` attempt | Hosted x64 + ARM64 Unit/Integration | `NOT_IMPLEMENTED` |
| **A-10** | **ACL Anomaly Rejection** | Inherited/world-writable ACE or reparse point/junction on `controlDir`, `lockDir`, backup dir, or residual file | `ipc-private-acl.ps1` rejects (`IPC_ACL_INVALID`); exits `0`; **no ACL loosening** | No `AGENT_REGISTER` attempt | Hosted x64 + ARM64 Integration | `NOT_IMPLEMENTED` |
| **A-11** | **Gateway Unavailable Refusal** | New boot $N+1$, valid residuals, Gateway offline / DNS failure / HTTP 5xx | Exits `0` (`GATEWAY_UNAVAILABLE_RECOVERY_DEFERRED`); residual locks remain **untouched** | N/A (offline) | Hosted x64 + ARM64 Integration | `NOT_IMPLEMENTED` |
| **A-12** | **Unresolved Mutation Quarantine** | Device has `stale` (`MUTATION_UNCERTAIN_ON_STALE` / `SESSION_SUPERSEDED_MUTATION_UNCERTAIN`) without `operatorReconciledAt` | Gateway returns `UNRESOLVED_MUTATION_AUDIT_REQUIRED`; local exits `0` fail-closed; residual backup/lock preserved for audit | Device remains offline/quarantined until admin acknowledges | Node + DO Integration Test | `NOT_IMPLEMENTED` |
| **A-13** | **Interrupted Recovery Transaction Idempotency** | Process killed mid-`ARCHIVING_RESIDUALS` or mid-`ARCHIVED` or mid-`SPAWNING_WORKER` | Next start reads `.recovery-journal.json`, completes archival idempotently using same backup dir, never double-executes tasks | Single-use `recoveryTicket` prevents split-brain | Hosted x64 + ARM64 Fault Injection | `NOT_IMPLEMENTED` |
| **A-14** | **Session Recovery Budget Preservation** | `.session-recovery.json` has `count=2, notBefore=future` before reboot | Reboot recovery moves only `.daemon.lock`/`.control.json`/`.health.json`/`.lock`; `.session-recovery.json` preserved intact & enforced on worker spawn | Worker obeys remaining cooldown | Hosted x64 + ARM64 Integration | `NOT_IMPLEMENTED` |
| **A-15** | **Issue #29 Full Regression Suite** | `tests/run-issue29-windows-tests.ts` + `npm test` + `dist/` parity | All existing Issue #29 tests & full suite pass (`0` skipped/relaxed assertions) | Session fencing & attempt ledger preserved | Linux + Windows x64 + ARM64 CI | `BASELINE_ONLY` (`55/55` on `df8152f`) |
| **A-16** | **Windows x64 & ARM64 Native CI** | `.github/workflows/vnext-ci.yml` on `windows-latest` (x64) + physical ARM64 isolated verification | All unit, integration, PS1 parser, and compiler-equivalence checks pass | DO & Node gateway tests pass | GitHub Actions + Physical ARM64 | `NOT_IMPLEMENTED` |
| **A-17** | **Workstation-1 Physical Reboot Acceptance** | Operator-authorized canary deployment on `Workstation-1` (`WS2` read-only untouched) | Real Windows Restart restores 1 daemon + 1 worker automatically with zero manual lock cleanup | Read-only DO SQLite confirms 1 online session, fresh `HEARTBEAT_ACK`, `0` fencing errors | Operator-Coordinated Physical Acceptance | `NOT_IMPLEMENTED` |
