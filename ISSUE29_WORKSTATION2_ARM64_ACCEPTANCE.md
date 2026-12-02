# DevSpace Ultra vNext — F08 Workstation-2 Windows ARM64 Focused Acceptance Report

- **Repository**: `h104651/devspace-ultra`
- **PR / Candidate Branch**: PR #30 (`fix/vnext-issue-29-session-recovery`)
- **Approved Candidate HEAD**: `c8b1359e661f357e06f1adbe6baaf2a030fa7de2`
- **Production Baseline**: `983bce1afe10c996632320c9a45a5573fdb71090`
- **Evidence Branch**: `evidence/issue29-arm64-acceptance`
- **Host Role**: Workstation-2
- **Acceptance Date (Local)**: `2026-12-02`
- **Overall Verdict**: **PASS** (Workstation-2 focused Windows ARM64 compatibility acceptance: **55 PASS / 0 FAIL**)

---

## A. 隔離環境與基線記錄 (Environment & Production Baseline)

### 1. Workstation-2 硬體與執行環境

| Property | Observed Value |
|---|---|
| Operating System | Microsoft Windows 11 Pro `10.0.28000` (`ARM 64-bit Processor`) |
| CPU | `NVIDIA RTX Spark N1X (6144-core GPU, 20-core CPU)` (`Architecture=12`, `AddressWidth=64`, `NumberOfCores=20`, `NumberOfLogicalProcessors=20`) |
| Node.js Runtime | `win32/arm64 v24.18.0` (`C:\Program Files\nodejs\node.exe`, native ARM64 verified via `process.arch === 'arm64'`) |
| npm | `11.16.0` |
| Git | `git version 2.55.0.windows.2` |
| Windows PowerShell 5.1 | `5.1.28000.2804` |
| Isolated Git Checkout | Fresh detached clone at `c8b1359e661f357e06f1adbe6baaf2a030fa7de2` |
| Credential Isolation Check | Only `vnext/.env.example` present in isolated checkout; zero production tokens, Device IDs, configs, control dirs, or gateways used |

### 2. Workstation-2 正式服務基線 (唯讀記錄，未停止或修改)

| Surface | Observed Baseline (`2026-12-02T17:30+08:00`) |
|---|---|
| Scheduled Task `DevSpaceUltra_LocalAgent` | `State=Running`, `LastRunTime=2026-11-27 12:01:37`, `LastTaskResult=267009` (`0x41301`), Action=`wscript.exe "...\devspace-ultra-983bce1\vnext\scripts\windows\launch-daemon.vbs"` |
| Launcher Process (`wscript.exe`) | PID `19008` (Parent `2884`), started `2026-11-27 12:01:37` |
| Daemon Process (`agent-daemon.js`) | PID `24320` (Parent `19008`), started `2026-11-27 12:01:37` |
| Agent Worker Process (`agent-cli.js`) | PID `4108` (Parent `24320`), started `2026-11-27 12:01:38` |
| Gateway TCP 443 Connection | PID `4108` holding `Established` outbound TCP `:443` connection |
| `~/.devspace-ultra` (Control & Locks) | `6` entries (`agent-control`, `agent-locks`, `.ipc`, `.control.json`, `.daemon.lock`, `.lock`), latest `2026-11-27 12:02:49` |
| `AppData\Local\devspace-ultra-config` | `4` entries (`logs`, `.env`, `projects.json`, `logs\agent-daemon.log`), latest `2026-11-27 12:01:38` |

---

## B. 專項驗收執行結果 (Focused Acceptance Execution)

All commands executed inside `<ISOLATED_WORKTREE>\vnext` locked at `c8b1359e661f357e06f1adbe6baaf2a030fa7de2`:

| Command | Exit Code | Result |
|---|---:|---|
| `node -p "process.platform + '/' + process.arch + ' ' + process.version"` | `0` | `win32/arm64 v24.18.0` |
| `npm install --ignore-scripts --no-audit --no-fund` | `0` | `added 105 packages in 1s` |
| `npm run build` | `0` | `tsc` completed cleanly |
| `git diff --exit-code -- dist/local-agent/client.js dist/cli/agent-cli.js dist/cloudflare/gateway-durable-object.js` | `0` | Zero drift on the 3 compiled artifacts |
| `npx --no-install ts-node tests/run-issue29-windows-tests.ts` | `0` | **55 PASS / 0 FAIL** (`82,795 ms`) |

### 測試分項彙總 (55 / 55 PASS)

| Suite | Passed | Failed | Verified Coverage |
|---|---:|---:|---|
| `runWindowsServiceStandardizationUnitTests` | `6` | `0` | Exit code classifications (`CLEAN=0`, `LOCK_CONFLICT=11`, `POLICY_REJECTED=12`, `SHUTDOWN_TIMEOUT=13`), least-privilege env allowlist & secret stripping, IPC/lock helpers |
| `runConnectionLifecycleFencingTests` (`T01–T24`) | `42` | `0` | Worker registration, Heartbeat ACK, gateway disconnect/reconnect, durable authority missing / session fencing, recovery backoff & budget exhaustion, fail-closed policy rejection |
| `runWindowsServiceDaemonIntegrationTests` | `7` | `0` | Private IPC directory ACL creation & `IPC_ACL_INVALID` fail-closed enforcement (Test 7), Daemon & Worker startup/STATUS heartbeat/IPC auth boundary/clean shutdown (Test 1), lock conflict fail-closed (Test 2), policy rejection fail-closed & daemon-owned recovery reservation (Test 3), network outage & worker reconnect preserving PID/lock (Test 4), log rotation & bounded crash circuit breaker (Test 5), shutdown timeout retaining lock & in-flight mutation protection (Test 6) |
| **Total (`run-issue29-windows-tests.ts`)** | **55** | **0** | All 55 focused Windows ARM64 compatibility assertions passed |

Per Workstation-2 focused scope: did **not** re-run the 648-test full regression suite (`npm test`) or the 30-minute, 8-minute (`60+120+300s`), and 5-minute real-time soak/cooldown/alert tests previously verified on Workstation-1.

---

## C. 正式環境零影響與清理驗證 (Production Non-Impact & Cleanup)

Post-test verification completed at `2026-12-02T17:34:53+08:00`:

| Check Surface | Pre-Test Baseline | Post-Test Result | Impact |
|---|---|---|---|
| `wscript.exe` (`launch-daemon.vbs`) | PID `19008`, started `2026-11-27 12:01:37` | PID `19008`, started `2026-11-27 12:01:37` | **None (not restarted)** |
| `agent-daemon.js` (`node.exe`) | PID `24320`, started `2026-11-27 12:01:37` | PID `24320`, started `2026-11-27 12:01:37` | **None (not restarted)** |
| `agent-cli.js` (`node.exe`) | PID `4108`, started `2026-11-27 12:01:38` | PID `4108`, started `2026-11-27 12:01:38` | **None (not restarted)** |
| Scheduled Task `DevSpaceUltra_LocalAgent` | `Running`, `LastRunTime=2026-11-27 12:01:37`, `LastTaskResult=267009` | `Running`, `LastRunTime=2026-11-27 12:01:37`, `LastTaskResult=267009` | **None** |
| Production Gateway TCP Connection | PID `4108` `Established` on port `443` | PID `4108` `Established` on port `443` | **Online & unaffected** |
| `~/.devspace-ultra` & `devspace-ultra-config` | `6` control/lock entries; `4` config/log entries | Exact same file names, sizes, and `LastWriteTime` timestamps | **None** |
| Leftover Test Processes / Tasks / `dsu-*` Dirs | `0` | `0` leftover test `node.exe` processes, `0` test scheduled tasks, `0` `dsu-*` dirs in `USERPROFILE` or `TEMP` | **Clean** |
| Isolated Checkout Tracked Files | Clean at `c8b1359e` | Restored `vnext/dist` and `vnext/package-lock.json` LF/CRLF working-tree markers; `git status --short` clean | **Zero product code edits** |

---

## D. 交付與原始佐證索引 (Artifacts)

- [`ISSUE29_WORKSTATION2_ARM64_ACCEPTANCE.md`](ISSUE29_WORKSTATION2_ARM64_ACCEPTANCE.md)
- [`ISSUE29_WORKSTATION2_TEST_RESULTS.json`](ISSUE29_WORKSTATION2_TEST_RESULTS.json)
- [`ISSUE29_WORKSTATION2_CLEANUP_RECEIPT.json`](ISSUE29_WORKSTATION2_CLEANUP_RECEIPT.json)
- [`evidence/raw-logs/ws2-f08-ab-build-and-dist-diff.log`](evidence/raw-logs/ws2-f08-ab-build-and-dist-diff.log)
- [`evidence/raw-logs/ws2-f08-b-issue29-windows-tests.log`](evidence/raw-logs/ws2-f08-b-issue29-windows-tests.log)
- [`evidence/raw-logs/ws2-f08-c-baseline-and-post-non-impact.log`](evidence/raw-logs/ws2-f08-c-baseline-and-post-non-impact.log)

*(Zero changes made to product code, `main`, PR #28, or PR #30 candidate `c8b1359e661f357e06f1adbe6baaf2a030fa7de2`.)*
