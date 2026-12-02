# DevSpace Ultra vNext — Issue #29 / PR #30 Windows ARM64 Isolated Acceptance Report

- **Repository**: `h104651/devspace-ultra`
- **PR / Candidate Branch**: PR #30 (`fix/vnext-issue-29-session-recovery`)
- **Approved Candidate HEAD**: `c8b1359e661f357e06f1adbe6baaf2a030fa7de2`
- **Production Baseline**: `983bce1afe10c996632320c9a45a5573fdb71090`
- **Evidence Branch**: `evidence/issue29-arm64-acceptance`
- **Acceptance Date (Local)**: `2026-12-02`
- **Overall Verdict**: **PASS** (within isolated Windows 11 ARM64 acceptance scope; production deployment/soak items listed under Unverified Matters remain separate release gates)

---

## 1. F08-A: Environment & Baseline Verification

| Property | Observed Value |
|---|---|
| Operating System | Microsoft Windows 11 專業版 `10.0.28000` (OS Build `28000`, ARM64) |
| CPU | `Snapdragon(R) X2 Plus - X2P42100 - Qualcomm Oryon(TM) CPU` (`Architecture=12`, `AddressWidth=64`, `NumberOfCores=6`) |
| Node.js Runtime | `win32/arm64 v22.23.2` (native ARM64 verified via `process.arch === 'arm64'`, no x64 emulation) |
| npm | `10.9.8` |
| Git | `git version 2.54.0.windows.1` |
| Windows PowerShell 5.1 | `5.1.28000.2952` |
| Isolated Git Checkout | Detached at `c8b1359e661f357e06f1adbe6baaf2a030fa7de2`; clean working tree prior to build/test |
| Credential Isolation Check | Zero `.env`, `service-config.json`, or production credentials in isolated checkout (`Only .env.example` and synthetic test fixtures) |
| Production Agent Baseline (Read-Only) | Scheduled Task `DevSpaceUltra_LocalAgent` (`Ready`, `Interactive / Limited`, `MultipleInstances=IgnoreNew`, pointing to `devspace-ultra-983bce1`); `0` active production `agent-daemon.js` / `agent-cli.js` `node.exe` processes running at baseline |

---

## 2. F08-B: Build & Full Regression Results

All commands executed inside `<isolated-worktree>/vnext` using native `win32/arm64` Node `v22.23.2`:

| Command | Exit Code | Result |
|---|---:|---|
| `node -p "process.platform + '/' + process.arch + ' ' + process.version"` | `0` | `win32/arm64 v22.23.2` |
| `npm install --ignore-scripts --no-audit --no-fund` | `0` | Installed `105` packages without running lifecycle scripts |
| `npm run build` | `0` | `tsc` completed cleanly |
| `git diff --exit-code -- dist/local-agent/client.js dist/cli/agent-cli.js dist/cloudflare/gateway-durable-object.js` | `0` | Zero byte/content drift on the 3 hotfix compiled artifacts |
| `npx --no-install ts-node tests/run-issue29-windows-tests.ts` | `0` | **55 PASS / 0 FAIL / 0 BLOCKED** (Unit: `6`, Fencing T01–T24 + Issue #29: `42`, Windows Service Daemon: `7`) |
| `npm test` (`ts-node tests/run-all-tests.ts`) | `0` | **648 PASS / 0 FAIL / 0 BLOCKED** across all 45 suites |

*(Note: After `npm test` and supplemental tests completed, `vnext/dist/*` line-ending LF/CRLF working-tree markers and `vnext/package-lock.json` were restored via `git checkout -- vnext/dist vnext/package-lock.json` and `vnext/.devspace-storage*` test artifacts were removed so zero product files were altered.)*

---

## 3. F08-C: Native Windows Security Acceptance (17/17 Verified)

| # | Requirement | Verification Evidence | Status |
|---:|---|---|---|
| 1 | Private IPC Directory ACL | `windows-service-daemon.test.ts` (Tests 1 & 7) + `F08-C-ACL` (`ipc-private-acl.ps1 -Create` -> `AreAccessRulesProtected=True`, owner=current user SID, DACL contains only current user, `S-1-5-18`, `S-1-5-32-544`; unprotected/tampered/junction fail closed) | PASS |
| 2 | Windows PowerShell 5.1 ACL Verification | Direct invocation of `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` (`5.1.28000.2952`) with sanitized `PSModulePath`; `F08-C-ACL` 3/3 negative fail-closed checks + Daemon Test 7 (`IPC_ACL_INVALID`) | PASS |
| 3 | Daemon & Worker Normal Startup | `windows-service-daemon.test.ts` Test 1 (`daemon` spawns `agent-cli.js`, lock PID matches `control.json` `agentPid`, custom `AGENT_NAME` honored) | PASS |
| 4 | Gateway Registration | `windows-service-daemon.test.ts` Test 1 (`Workstation-Custom-1` registered on loopback `GatewayServer`) + `T01` | PASS |
| 5 | Heartbeat ACK | `windows-service-daemon.test.ts` Test 1 (`STATUS` IPC returns `gatewayConnection.recentAck === true`) + correlated `AGENT_HEARTBEAT_ACK` test | PASS |
| 6 | Normal Network Disconnect & Reconnect | `windows-service-daemon.test.ts` Test 4 (gateway stopped 400ms and restarted on same loopback port; worker reconnects preserving same `agentPid`) | PASS |
| 7 | Authority Missing Recovery | `windows-service-daemon.test.ts` Test 4 (`1008, Session fenced: authority missing` -> `RECONNECT_BACKOFF`) + `connection-lifecycle-fencing.test.ts` loopback scenarios (`error-only`, `close-only`, `both`) | PASS |
| 8 | Daemon-Owned Persistent Recovery Budget | `windows-service-daemon.test.ts` Tests 3 & 4 + `F08-D-1`, `F08-D-2`, `F08-D-3`, `F08-D-EXHAUST` (`<hash>.session-recovery.json` created and updated solely by daemon) | PASS |
| 9 | Recovery State Atomic Save | `ipc-security.js` `atomicJson` (`wx` temp + `renameSync`) verified in `F08-D-1` (`tmpFiles=0`, valid `version: 1` JSON) | PASS |
| 10 | External IPC Cannot Request Recovery Budget | `windows-service-daemon.test.ts` Test 4 (`SESSION_RECOVERY_RESERVE` over external mailbox IPC rejected with `FORBIDDEN_ACTION`; unauthorized token -> `UNAUTHORIZED`; `EXEC_SHELL` -> `FORBIDDEN_ACTION`) | PASS |
| 11 | Duplicate Session Rejection | `F08-C-DUP` (real loopback `GatewayServer` + 2 `LocalAgentClient` instances: incumbent remains online, duplicate rejected with `Duplicate active device instance`) + `T07` | PASS |
| 12 | Device Revocation Fail-Closed | `windows-service-daemon.test.ts` Test 3 (revoked device -> worker exits `12` `POLICY_REJECTED`, daemon writes `FAIL_CLOSED` health, exits `0` without restarting, monitor exits `1` `ALERT`) + `T20` | PASS |
| 13 | Worker Lock Retained Across Reconnect | `windows-service-daemon.test.ts` Test 4 (`<hash>.lock` verified intact during `RECONNECT_BACKOFF` and after transient disconnect) | PASS |
| 14 | Manual Graceful Shutdown | `windows-service-daemon.test.ts` Test 1 (`ipc-control.js shutdown` -> `clean=true, lockRetained=false`, lock & control removed, monitor reports `EXPECTED_STOP` exit `0`) | PASS |
| 15 | In-Flight Mutation Shutdown Timeout | `windows-service-daemon.test.ts` Test 6 (`ipc-control.js shutdown --timeout-ms 600` during `local:build_project` -> `clean=false, exitCode=13, lockRetained=true`, task never marked `succeeded`) | PASS |
| 16 | Circuit Breaker | `windows-service-daemon.test.ts` Test 5 (`maxRapidRestarts=2` -> `CIRCUIT_BREAKER`, daemon exits `0` without loop, logs rotated and secrets redacted) | PASS |
| 17 | Health Monitor Healthy / Offline / Manual Stop Detection | `windows-service-daemon.test.ts` Tests 1 & 3 (`HEALTHY`, `EXPECTED_STOP`, `FAIL_CLOSED` -> `ALERT`) + `F08-C-MON-5M` (`PENDING` exit `0` -> simulated 5m elapsed -> `ALERT` exit `1`) | PASS |

---

## 4. F08-D: Cross-Process Recovery Budget Verification

Executed via real `agent-daemon.js`, `agent-cli.js`, `ipc-control.js`, and loopback `GatewayServer` processes in `run-f08-cd-supplemental.js` (`EXIT_SUPPLEMENTAL=0`, `11/11 PASS`), explicitly distinguishing **real wall-clock** vs **simulated cooldown-elapsed** steps:

| Check | Clock Mode | Observed Result |
|---|---|---|
| 1st Recovery = 60s (`F08-D-1`) | **Real wall-clock** | Real fence `1008` produced `count: 1`, `remainingMs ~= 59875ms`, `tmpFiles=0` |
| 2nd Recovery = 120s across Daemon Restart (`F08-D-2`) | **Real wall-clock** (~60s wait) | Stopped Daemon #1, started Daemon #2 with same `controlDir`; Daemon #2 preserved `count=1`, waited real cooldown, fenced -> `count: 2`, `remainingMs ~= 119981ms` |
| Daemon Restart During Active Cooldown (`F08-D-DAEMON-RESTART`) | **Real wall-clock** | Started Daemon #3 while `count=2` cooldown active; passed `--supervised-recovery-delay-ms 114168` to new worker; worker stayed in cooldown |
| Worker Restart Preserves Budget (`F08-D-WORKER-RESTART`) | **Real daemon, simulated worker crash (`exit 1`)** | Worker 1 crashed (`exit=1`) -> same daemon restarted Worker 2 with `--supervised-recovery-delay-ms 102611`; `count` remained `2` |
| 3rd Recovery = 300s (`F08-D-3`) | **Simulated cooldown elapsed** (`notBefore` backdated between real processes) | Real Daemon #4 + Worker fenced -> `count: 3`, `remainingMs ~= 299873ms` |
| Exceeding Budget Fail-Closed (`F08-D-EXHAUST`) | **Simulated cooldown elapsed** (`notBefore` backdated between real processes) | 4th fence on real Daemon #5 + Worker -> budget denied, worker exited `12` (`POLICY_REJECTED`), daemon wrote `FAIL_CLOSED` health and exited `0` |
| Unverified / Corrupted / Clock-Tampered State (`F08-D-CORRUPT`) | **Direct file + simulated clock** | `{corrupted_json` and `count: 99` caused real daemon to exit `0` with `FAIL_CLOSED` (`RECOVERY_STATE_UNVERIFIED`) without resetting file; future `notBefore` threw clock-audit error |
| Old / Uncertain Mutation Not Re-Executed (`F08-D-NO-REEXEC`) | **Real + simulated cooldown elapsed** | Completed mutation ran once (`count=1`) and stale uncertain mutation (`MUTATION_UNCERTAIN_ON_STALE`) remained `stale` across recovery reconnect; execution count stayed `1` |

---

## 5. F08-E: Health Monitor Scheduled Task Isolated Verification

Executed in `run-f08-e-scheduled-task.js` (`EXIT_F08E=0`, `6/6 PASS`) using unique temporary task names (`DevSpaceUltra_HealthMonitor_F08E_Reg_4aa35ab7` and `DevSpaceUltra_HealthMonitor_F08E_Exec_4aa35ab7`) and isolated `controlDir` / `lockDir` / `configDir`:

| Check | Clock Mode | Observed Result |
|---|---|---|
| `register-health-monitor-task.ps1` Contract (`F08-E-REG`) | Real Task Scheduler | Enforced `-ConfirmInstall`, refused duplicate overwrite, registered `Interval=PT1M`, `LogonType=Interactive`, `RunLevel=Limited`, `MultipleInstances=IgnoreNew` |
| 1-Min Periodic Trigger & Healthy (`F08-E-PERIODIC-HEALTHY`) | **Real wall-clock 1-min trigger** | Automatic run1 (`16:14:21+08:00`) & run2 (`16:15:22+08:00`), `LastTaskResult=0`, `.monitor-health.json` `phase=HEALTHY` |
| `MultipleInstances=IgnoreNew` (`F08-E-IGNORE-NEW`) | Real Task Scheduler | Verified `Settings.MultipleInstances === 'IgnoreNew'` under back-to-back `Start-ScheduledTask` calls |
| Manual Graceful Stop (`F08-E-EXPECTED-STOP`) | Real Task Scheduler | After `ipc-control.js shutdown`, scheduled task returned `LastTaskResult=0`, `phase=EXPECTED_STOP`, `reason=OPERATOR_STOP`, no agent restarted |
| 5-Min Persistent Unhealthy (`F08-E-5M-ALERT`) | **Simulated 5m clock** (`firstUnhealthyAt` backdated) | 1st run `PENDING`; after backdating `firstUnhealthyAt` by `301_000ms`, scheduled task returned `LastTaskResult=1`, `phase=ALERT`, `reason=DAEMON_UNAVAILABLE` |
| Fail-Closed & Zero Mutation (`F08-E-FAILCLOSED-NOOP`) | Real Task Scheduler | With `FAIL_CLOSED` health, sentinel `.lock`, and sentinel `.session-recovery.json`, scheduled task immediately returned `LastTaskResult=1`, `phase=ALERT`, `lockIntact=true`, `budgetIntact=true`, `agentRestarted=false` |

---

## 6. F08-F: Production Non-Impact & Cleanup Summary

- **Production Scheduled Task (`DevSpaceUltra_LocalAgent`)**: Completely untouched (`State=Ready`, `Principal=testuser / Interactive / Limited`, `Action=wscript.exe "...\devspace-ultra-983bce1\vnext\scripts\windows\launch-daemon.vbs"`, `LastRunTime=2026-12-02T14:08:06+08:00`, `LastTaskResult=0`).
- **Production Processes / Release Dir / Config / Control Dir**: `0` production `agent-daemon.js` or `agent-cli.js` processes before and after; all timestamps and file counts in `~\.devspace-ultra`, `AppData\Local\devspace-ultra-config`, and `AppData\Local\devspace-ultra-983bce1` remained identical to baseline.
- **Test Cleanup**: All temporary `dsu-*` directories under user profile and all `DevSpaceUltra_HealthMonitor_F08E_*` scheduled tasks were removed and verified absent.
- Detailed before/after comparison is in `ISSUE29_ARM64_PRODUCTION_NON_IMPACT.md` and `ISSUE29_ARM64_CLEANUP_RECEIPT.json`.

---

## 7. Real-Time Verification & Final Closure Updates

All three real-time acceptance items previously listed under Unverified Matters have now been executed and passed under real wall-clock timing in isolated loopback environments (no clock manipulation, no backfilled timestamps, zero product code changes, zero re-run of the 648 regression suite):

1. **Real 30-Minute Stable-Session Reset Soak (`F08-B-1`, `EXIT_B1=0`)**: Passed (`1,831,202 ms` / `30m 31.2s` continuous `REGISTERED` + `HEARTBEAT_ACK` -> 2nd fence reset recovery budget `1 -> 0 -> 1` with `remainingMs=59,932 ms` -> clean `75,132 ms` reconnect).
2. **Full Real-Time `60 + 120 + 300s` Exhaustion Chain (`F08-B-2`, `EXIT_B2=0`)**: Passed (`90,596 ms` -> `156,104 ms` -> `319,631 ms` -> 4th fence failed closed in `2,599 ms`, `workerExitCode=12` `POLICY_REJECTED`, `daemonExit=0`, `health=FAIL_CLOSED`).
3. **Full Real-Time 5-Minute Monitor Scheduled Task `ALERT` (`F08-B-3`, `EXIT_B3=0`)**: Passed (`HEALTHY` exit `0` -> stopped loopback Gateway -> Runs 2–7 `PENDING` exit `0` up to `292,806 ms` -> Run 8 at `336,093 ms` returned `ALERT` exit `1` via Windows Task Scheduler).
4. **Workstation-1 Production Offline Read-Only RCA & Sanitized Round 1 Artifacts**: Included under [`evidence/rca/`](evidence/rca/WORKSTATION1_OFFLINE_RCA_2026-12-02.md), [`evidence/scripts/`](evidence/scripts/), [`evidence/raw-logs/`](evidence/raw-logs/), and [`ISSUE29_ARM64_REALTIME_VERIFICATION_REPORT.md`](ISSUE29_ARM64_REALTIME_VERIFICATION_REPORT.md).

### Remaining External Release Gates (Out of Isolated Host Scope)
1. **Production Cloudflare Gateway / Live Production Agent**: Excluded by mandatory safety constraints (no Cloudflare deploy, no production token/device usage, no production Agent start/stop). Production Worker/DO log correlation remains a separate gate.
2. **External Remote Alert Delivery**: Windows Task Scheduler exit code and `.monitor-health.json` are local alert surfaces only.
