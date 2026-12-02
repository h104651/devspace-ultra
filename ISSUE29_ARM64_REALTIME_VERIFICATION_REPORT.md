# Issue #29 ARM64 Final Closure — Real-Time Verification & Reproducible Evidence Report

- **Repository**: `h104651/devspace-ultra`
- **Approved Candidate HEAD**: `c8b1359e661f357e06f1adbe6baaf2a030fa7de2`
- **Prior Evidence HEAD**: `e94a86801250b174ac62efcd46a1f4f49cfc3227`
- **Production Baseline**: `983bce1afe10c996632320c9a45a5573fdb71090`
- **Evidence Branch**: `evidence/issue29-arm64-acceptance`
- **Runtime**: `win32/arm64 v22.23.2` (native Windows 11 Build `28000` ARM64, Snapdragon X2 Plus)
- **Round 2 Scope**: Zero re-run of already-passed 648-test regression suite; zero product code modifications; zero clock manipulation or timestamp backfilling.

---

## 1. Real-Time Loopback Acceptance Summary (3/3 PASS, Real Wall-Clock)

All three real-time tests executed in completely isolated loopback environments (`127.0.0.1` `GatewayServer`, isolated `USERPROFILE`, `DEVSPACE_CONFIG_DIR`, `DEVSPACE_LOG_DIR`, `DEVSPACE_AGENT_LOCK_DIR`, `DEVSPACE_AGENT_CONTROL_DIR`, and independent test device identities) with **zero clock overrides and zero backfilled timestamps**:

| Test ID | Scenario | Clock Mode | Duration / Key Measurements | Exit Code | Verdict |
|---|---|---|---|---:|---|
| `F08-B-1` | Continuous 30-Min Stable `REGISTERED` + `HEARTBEAT_ACK` -> Recovery Budget Reset | **Real wall-clock** | Pre-fence `count=1` (`remainingMs=59,749 ms`) -> real reconnect (`91,919 ms`) -> uninterrupted `1,831,202 ms` (`30m 31.2s`, 25 checkpoints all `HEARTBEAT_ACK`, `recentAck=true`) -> 2nd fence reset `count` (`1 -> 0 -> 1`, `remainingMs=59,932 ms`, NOT `120s`) -> post-reset reconnect (`75,132 ms`) & clean IPC shutdown | `0` | **PASS** |
| `F08-B-2` | Full Real-Time `60s + 120s + 300s` Cooldown Chain & 4th Recovery Fail-Closed | **Real wall-clock** | Fence #1 (`60s`): `90,596 ms` real wait (`count=1`); Fence #2 (`120s`): `156,104 ms` real wait (`count=2`); Fence #3 (`300s`): `319,631 ms` real wait (`count=3`); Fence #4: failed closed in `2,599 ms` (`workerExitCode=12` `POLICY_REJECTED`, `health=FAIL_CLOSED`, `daemonExit=0`, lock & control removed) | `0` | **PASS** |
| `F08-B-3` | Health Monitor Persistent Unhealthy 5 Min -> Scheduled Task `ALERT` | **Real wall-clock + Windows Task Scheduler (`PT1M`)** | Run 1 (`16:52:36+08:00`): `HEALTHY` (`LastTaskResult=0`) -> stopped loopback Gateway (`recentAck=false`) -> Runs 2–7 (`unhealthyElapsedMs`: `0`, `69,362`, `113,959`, `195,331`, `223,825`, `292,806 ms`) stayed `PENDING` (`LastTaskResult=0`) -> Run 8 (`unhealthyElapsedMs=336,093 ms >= 300,000 ms`): automatic `ALERT` (`reason=GATEWAY_OR_WORKER_UNVERIFIED`, `LastTaskResult=1`) | `0` | **PASS** |

### Raw Logs & Reproducible Scripts
- `F08-B-1`: [`evidence/scripts/run-f08-b1-realtime-30m-reset.js`](evidence/scripts/run-f08-b1-realtime-30m-reset.js), [`evidence/raw-logs/f08-b1-realtime-30m-reset.log`](evidence/raw-logs/f08-b1-realtime-30m-reset.log), [`evidence/raw-logs/f08-b1-realtime-30m-reset.json`](evidence/raw-logs/f08-b1-realtime-30m-reset.json)
- `F08-B-2`: [`evidence/scripts/run-f08-b2-realtime-cooldown-exhaust.js`](evidence/scripts/run-f08-b2-realtime-cooldown-exhaust.js), [`evidence/raw-logs/f08-b2-realtime-cooldown-exhaust.log`](evidence/raw-logs/f08-b2-realtime-cooldown-exhaust.log), [`evidence/raw-logs/f08-b2-realtime-cooldown-exhaust.json`](evidence/raw-logs/f08-b2-realtime-cooldown-exhaust.json)
- `F08-B-3`: [`evidence/scripts/run-f08-b3-realtime-monitor-5m-alert.js`](evidence/scripts/run-f08-b3-realtime-monitor-5m-alert.js), [`evidence/raw-logs/f08-b3-realtime-monitor-5m-alert.log`](evidence/raw-logs/f08-b3-realtime-monitor-5m-alert.log), [`evidence/raw-logs/f08-b3-realtime-monitor-5m-alert.json`](evidence/raw-logs/f08-b3-realtime-monitor-5m-alert.json)

---

## 2. Reproducible Round 1 Evidence & Diagnostics Included (Section A)

- **Sanitized Reproducible Scripts** (no credentials, private project references, or hardcoded personal paths):
  - [`evidence/scripts/run-f08-cd-supplemental.js`](evidence/scripts/run-f08-cd-supplemental.js)
  - [`evidence/scripts/run-f08-e-scheduled-task.js`](evidence/scripts/run-f08-e-scheduled-task.js)
- **Sanitized Raw Logs, Exit Codes, Timestamps & Assertions**:
  - Execution index: [`evidence/raw-logs/f08-round1-execution-index.json`](evidence/raw-logs/f08-round1-execution-index.json)
  - Build & dist diff (`EXIT_ARCH=0`, `EXIT_INSTALL=0`, `EXIT_BUILD=0`, `EXIT_DIFF=0`): [`evidence/raw-logs/f08-ab-build-and-dist-diff.log`](evidence/raw-logs/f08-ab-build-and-dist-diff.log)
  - Issue #29 Windows subset (`55/55`, `EXIT_ISSUE29_TESTS=0`): [`evidence/raw-logs/f08-b-issue29-windows-tests.log`](evidence/raw-logs/f08-b-issue29-windows-tests.log)
  - Full regression (`648/648` across 45 suites, `EXIT_NPM_TEST=0`): [`evidence/raw-logs/f08-b-npm-test-full-regression.log`](evidence/raw-logs/f08-b-npm-test-full-regression.log)
  - F08-C/D supplemental (`11/11`, `EXIT_SUPPLEMENTAL=0`): [`evidence/raw-logs/f08-cd-supplemental.log`](evidence/raw-logs/f08-cd-supplemental.log)
  - F08-E `LastTaskResult` UInt32/Int64 diagnostic before fix (`2147946720` / `0x800710E0` `System.Int32` overflow, `EXIT_F08E=1`): [`evidence/raw-logs/f08-e-scheduled-task-pre-fix-int32-overflow.log`](evidence/raw-logs/f08-e-scheduled-task-pre-fix-int32-overflow.log)
  - F08-E after `[int64]$info.LastTaskResult` + `IgnoreNew` `0 || 2147946720` fix (`6/6`, `EXIT_F08E=0`): [`evidence/raw-logs/f08-e-scheduled-task-post-fix.log`](evidence/raw-logs/f08-e-scheduled-task-post-fix.log)
  - Round 1 post-test production non-impact snapshot: [`evidence/raw-logs/f08-f-post-test-non-impact-snapshot.log`](evidence/raw-logs/f08-f-post-test-non-impact-snapshot.log)

*(Note on `F08-B-3` diagnostic tuning during Round 2: in the first full-loop run `task-150`, polling `Get-ScheduledTaskInfo` via PowerShell 5.1 every 2.5s contended with `monitor-agent-health.js` / `ipc-control.js` PowerShell ACL subprocesses (`15s` timeout), causing one run after `ALERT` transition (`unhealthyElapsedMs=343,949 ms`) to exit `2`. Switching the test watcher to read `.monitor-health.json` `recordedAt` in pure Node and query `Get-ScheduledTaskInfo` once per minute resolved the test-harness contention cleanly in `task-164` (`EXIT_B3=0`) with zero product code modifications.)*

---

## 3. Workstation-1 Production Offline Read-Only RCA (Section C)

Full RCA and sanitized production daemon log:
- [`evidence/rca/WORKSTATION1_OFFLINE_RCA_2026-12-02.md`](evidence/rca/WORKSTATION1_OFFLINE_RCA_2026-12-02.md)
- [`evidence/rca/agent-daemon-prod-2026-12-02.sanitized.log`](evidence/rca/agent-daemon-prod-2026-12-02.sanitized.log)

Key findings:
- **Last start / registration**: Scheduled Task `DevSpaceUltra_LocalAgent` launched at `2026-12-02 14:08:06+08:00`; daemon started `14:08:07.314+08:00`, worker PID `36828` started `14:08:08.121+08:00`, lock ownership confirmed `14:08:12.019+08:00`; Gateway last heartbeat was `15:21:49+08:00` (`lived=4464s`).
- **Disconnect reason & WebSocket Close Code**: `Session rejected by gateway (Session fenced)` -> WebSocket Close Code `1008` (proven by `983bce1` `client.ts:255-265` and `gateway-durable-object.ts:333,1330`).
- **Worker & Daemon Termination**: Worker exited `code=12` (`POLICY_REJECTED`) at `15:22:32.122+08:00`; daemon halted auto-restart fail-closed (`Lock exists=false`) and exited `0` at `15:22:32.123+08:00`.
- **Same as Issue #29?**: **Yes** — exact pre-fix `983bce1` failure mode (same pattern also seen on `2026-11-25` and `2026-12-01` in `agent-daemon.log`).
- **Residual Lock / Unconfirmed Mutation Task**: `0` residual `.lock` files; `0` running agent processes; clean `timeout=3000ms` exit (`code=12`, not `13`) with no local task errors.
