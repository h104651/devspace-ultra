# DevSpace Ultra vNext — F09-D Workstation-1 Production Canary Upgrade Report

- **Repository**: `h104651/devspace-ultra`
- **Issue / PR**: Issue #29 / PR #30 (Merged)
- **Target `main` SHA**: `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`
- **Previous Rollback SHA**: `983bce1afe10c996632320c9a45a5573fdb71090`
- **Cloudflare Gateway**: Version `#103` (`20a944b9-9492-42a8-8f72-5eb758bddcf0`), `100%` active; Rollback Version `#102` (`47035760-9a78-4027-be86-b9a57870aee1`)
- **Execution Host**: `Workstation-1` (`TESTPC`, `win32/arm64`, Node `v22.23.2`, Device ID `win11-arm64-workstation`)
- **Canary Window**: `2026-12-03T02:24:33Z` – `2026-12-03T02:57:23Z` (`10:24:33` – `10:57:23+08:00`, **32.8 分鐘**)
- **Overall Verdict**: **PASS**

---

## 1. 安全邊界與禁制遵守 (Scope & Guardrails)

- 未更新、未重啟或修改 `Workstation-2` (`win11-arm64-node2`)。
- 未修改 PR #28。
- 未再次部署 Cloudflare Gateway（唯讀 API 與 DO `SELECT` 查詢 `rows_written = 0`）。
- 未強制刪除 `.lock`、未放寬 `.devspace-ultra` ACL、未清除 Recovery Budget、未重新註冊 Device 或變更 `projects.json` 權限。
- 未取消或重新派發原 queued `local:project_status` 任務。
- 未自行安裝選配之 `DevSpaceUltra_HealthMonitor` 排程（僅確認腳本可用性）。
- 未對正式 Gateway 注入故障。

---

## 2. 更新前確認 (Pre-Upgrade Verification)

原始紀錄見 [`evidence/raw-logs/f09d-ws1-release-and-switch.log`](evidence/raw-logs/f09d-ws1-release-and-switch.log) 與 [`evidence/raw-logs/f09d-cloudflare-do-verification.log`](evidence/raw-logs/f09d-cloudflare-do-verification.log)：

| Check Item | Observed Result | Status |
|---|---|---|
| Workstation-1 本機程序 | 無任何 `agent-daemon.js` / `agent-cli.js` Node 程序運行 | **PASS** |
| Lock / Control 狀態 | `agent-locks` 為空；`agent-control` ACL 僅限 `SYSTEM`/`Administrators`/`TESTPC\testuser`；`ipc-control.js status` 回傳 `CONTROL_NOT_FOUND` | **PASS** |
| 原 Scheduled Task | `DevSpaceUltra_LocalAgent` (`Ready`, `LastTaskResult=0`) 指向 `devspace-ultra-983bce1` | **PASS** |
| Gateway 版本確認 | Deployment `ebc0f281-7274-4486-bc60-1bf1b3a1bc3f` 100% 指向 Version `#103` (`20a944b9-9492-42a8-8f72-5eb758bddcf0`) | **PASS** |
| Gateway 任務盤點 (DO SQLite) | 僅 1 筆 queued 唯讀任務 `task-571ca61e14f6a4b9` (`local:project_status`, `local:read`, `targetDeviceId=win11-arm64-workstation`)；其他活躍／Mutation 任務為 `0` | **PASS** |
| Gateway 設備狀態 | `win11-arm64-workstation` (`offline`)；`win11-arm64-node2` (`online`)；`kill_switch_state` 未啟用 | **PASS** |

---

## 3. 正式 Release 建立與編譯一致性 (Release Build & Parity)

1. 建立全新獨立 Release 目錄：`C:\Users\testuser\AppData\Local\devspace-ultra-df8152f`
2. 精確鎖定 HEAD：`df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`
3. 於 `vnext` 執行 `npm ci --ignore-scripts --no-audit --no-fund` 與 `npm run build`（`win32/arm64 v22.23.2`）。
4. 編譯產物一致性驗證：
   - `git diff --exit-code -- dist/local-agent/client.js dist/cli/agent-cli.js dist/cloudflare/gateway-durable-object.js` -> **Exit Code `0`**
   - `git diff --ignore-cr-at-eol --stat` -> **空輸出**（全量 `dist/` 語義零差異，僅 Windows `core.autocrlf` CRLF 提示）。
5. 保留舊版 `C:\Users\testuser\AppData\Local\devspace-ultra-983bce1` 作為本機回滾目標；沿用 `C:\Users\testuser\AppData\Local\devspace-ultra-config` 之 `.env`（不含管理密鑰）與 6 專案 `projects.json`。

---

## 4. 正式 Agent 切換與回滾準備 (Task Switch & Rollback Evidence)

- **排程備份與匯出**：備份至 `C:\Users\testuser\AppData\Local\devspace-ultra-backups\pre-df8152f-20261203\`（含原 `DevSpaceUltra_LocalAgent.xml`、`service-config-983bce1.json`、`version-info.json`）。
- **脫敏切換對照**：
  - 切換前 XML：[`evidence/raw-logs/f09d-ws1-task-pre-switch.sanitized.xml`](evidence/raw-logs/f09d-ws1-task-pre-switch.sanitized.xml)
  - 切換後 XML：[`evidence/raw-logs/f09d-ws1-task-post-switch.sanitized.xml`](evidence/raw-logs/f09d-ws1-task-post-switch.sanitized.xml)
  - 回滾就緒清單：[`evidence/raw-logs/f09d-ws1-rollback-readiness.json`](evidence/raw-logs/f09d-ws1-rollback-readiness.json)
  - 前後比對僅 `<Arguments>` 與 `<WorkingDirectory>` 由 `devspace-ultra-983bce1` 更新為 `devspace-ultra-df8152f`，`InteractiveToken`、`Limited`、`Delay=PT10S`、`IgnoreNew`、`RestartOnFailure=3/PT1M` 完全維持。
- **切換流程**：
  1. 複驗零殘留 `node.exe` agent 程序及零 `.lock`。
  2. 設定新版 `service-config.json` 並以 `service-config.js` 驗證輸出。
  3. 執行新版 `register-agent-task.ps1 -ReplaceExisting`。
  4. 執行 `start-agent.ps1`：`Daemon PID 21344`、`Agent PID 11380`、`Lock Owner Verified: True`。
  5. 執行 `check-status.ps1`：第 2 次輪詢即確認 `[GATEWAY_ACK_RECENT] 2026-12-03T02:24:51.912Z | Age: 4982 ms`。

---

## 5. Canary 驗收與 30 分鐘穩定性結果

原始紀錄見 [`evidence/raw-logs/f09d-ws1-canary-30m-soak.log`](evidence/raw-logs/f09d-ws1-canary-30m-soak.log) 與 [`evidence/raw-logs/f09d-cloudflare-do-verification.log`](evidence/raw-logs/f09d-cloudflare-do-verification.log)（註：本機 UTC 時鐘較 Cloudflare Edge `Date` header 快約 46 秒）：

| Checkpoint | Local UTC | Daemon / Worker PID | Uptime (ms) | `check-status.ps1` / IPC ACK | DO `WS1` Status | DO `WS2` Status | Active Tasks |
|---|---|---|---|---|---|---|---|
| Initial | `02:25:10Z` | `21344` / `11380` | `35,383` | `HEARTBEAT_ACK` (`recentAck=true`) | `online` | `online` | `0` |
| T+11.4m | `02:35:52Z` | `21344` / `11380` | `686,375` | `HEARTBEAT_ACK` (`age=765ms`) | `online` | `online` | `0` |
| T+22.0m | `02:46:27Z` | `21344` / `11380` | `1,319,134` | `HEARTBEAT_ACK` (`age=12788ms`) | `online` | `online` | `0` |
| T+31.9m | `02:56:24Z` | `21344` / `11380` | `1,917,056` | `HEARTBEAT_ACK` (`age=6195ms`) | `online` (`1796266549405`) | `online` (`1796266550084`) | `0` |
| Final T+32.8m | `02:57:23Z` | `21344` / `11380` | `~1,969,000` | `HEARTBEAT_ACK` (`02:57:14.621Z`) | — | — | — |

### 驗收項目核對
- **Release SHA & PID**：`df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`；Daemon `21344` / Worker `11380` 全程 32.8 分鐘未重啟（`consecutiveRapidExits = 0`、`lastExitClassification = null`、`.recovery-budget.json` 未產生）。
- **原 queued 唯讀任務**：`task-571ca61e14f6a4b9` (`local:project_status`) 於啟動後隨即以單次嘗試 `attempt-1-21d017fb` 成功完成（`status = succeeded`，DO `startedAt = 1796264640032`、`completedAt = 1796264646309`），無重複執行。
- **Health Monitor 可用性**：`monitor-agent-health.js`（`node --check` exit `0`）與 `register-health-monitor-task.ps1` 就緒；`DevSpaceUltra_HealthMonitor` 維持未安裝。
- **Workstation-2 零影響**：`win11-arm64-node2` 全程維持 `online`，未受操作或中斷。

### 誠實異常／審計紀錄觀察 (DO `audit_logs`)
- **無 `POLICY_REJECTED`、無進程重啟、無重複任務執行**。
- **無縫傳輸重連與 DO Watchdog 審計噪音（供審查注意）**：
  - 於 T+27m（`1796266269038` / `1796266319393`，即 `02:51:09Z` / `02:51:59Z` DO 時鐘）發生網路／Edge 暫態傳輸重連，同一 Worker PID `11380` 透過 PR #30 的 `reconnectProof` + `reconnectSequence`（`canResumeSession = true`）無縫恢復單一有效 Session（TCP 本機埠由 `59849` 切換至 `49255`，未觸發進程退出或 `POLICY_REJECTED`），DO 記錄 `3` 筆 `AGENT_SESSION_SUPERSEDED`。
  - 隨後 Gateway DO 的 `runWatchdogStaleEviction` 於每 30 秒 alarm 對尚未自 `ctx.getWebSockets()` 移除之已取代／關閉中舊 socket 寫入 `SESSION_FENCED_REJECT` (`{"reason":"Session fenced","source":"watchdog"}`)（Workstation-1 共 `17` 筆；同期未升級之 Workstation-2 亦記錄 `45` 筆）。此現象屬於 Gateway DO watchdog 未先略過已關閉中舊 socket 所產生的審計噪音，並未影響現行有效 Session 或 Workstation-1 任務執行。
