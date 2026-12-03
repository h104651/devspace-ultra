# DevSpace Ultra vNext — F09-E Workstation-2 Production Upgrade Report

- **Repository**: `h104651/devspace-ultra`
- **Issue / PR**: Issue #29 / PR #30 (Merged)
- **Target `main` SHA**: `df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`
- **Previous Rollback SHA**: `983bce1afe10c996632320c9a45a5573fdb71090`
- **Cloudflare Gateway**: Version `#103` (`20a944b9-9492-42a8-8f72-5eb758bddcf0`), `100%` active; Rollback Version `#102` (`47035760-9a78-4027-be86-b9a57870aee1`)
- **Execution Host**: `Workstation-2` (`TESTPC`, `win32/arm64`, Node `v24.18.0`, Device ID `win11-arm64-node2`)
- **Soak Window**: `2026-12-03T04:06:37.452Z` – `2026-12-03T04:39:31.834Z` (`12:06:37` – `12:39:31+08:00`, **32.9 分鐘**)
- **Overall Verdict**: **PASS**

---

## 1. 安全邊界與禁制遵守 (Scope & Guardrails)

- 未修改、未停止或重啟 `Workstation-1` (`win11-arm64-workstation`)。
- 未再次部署 Cloudflare Gateway（唯讀 Cloudflare API 與 DO `SELECT` 查詢 `rows_written = 0`）。
- 未修改 PR #28。
- 未強制刪除 `.lock`、未放寬 `.devspace-ultra` ACL、未清除 Recovery Budget。
- 未擴大 `Workstation-2` 權限、未重新註冊 Device、未變更 `projects.json` 或 `.env` 唯讀設定（維持 `ALLOW_RAW_SHELL=false` 與 3 專案唯讀權限）。
- 未自行安裝選配之 `DevSpaceUltra_HealthMonitor` 排程（僅執行 `node --check` 確認腳本可用性）。

---

## 2. 更新前確認 (Pre-Upgrade Verification)

原始紀錄見 [`evidence/raw-logs/f09e-ws2-release-and-switch.log`](evidence/raw-logs/f09e-ws2-release-and-switch.log) 與 [`evidence/raw-logs/f09e-cloudflare-do-verification.log`](evidence/raw-logs/f09e-cloudflare-do-verification.log)：

| Check Item | Observed Result | Status |
|---|---|---|
| Gateway 版本確認 | Deployment `ebc0f281-7274-4486-bc60-1bf1b3a1bc3f` 100% 指向 Version `#103` (`20a944b9-9492-42a8-8f72-5eb758bddcf0`) | **PASS** |
| Gateway 活躍任務與 Mutation (DO SQLite) | 活躍任務（`queued`/`claimed`/`acknowledged`/`running`/`retrying`）為 `0` 筆，未確認 Mutation `0` 筆，`kill_switch_state` 未啟用 | **PASS** |
| Gateway 設備狀態 | `win11-arm64-node2` (`online`)、`win11-arm64-workstation` (`online`) | **PASS** |
| Workstation-2 本機程序 | Launcher `19008` / Daemon `24320` / Worker `4108` 指向 `devspace-ultra-983bce1`；TCP `:443` `Established` | **PASS** |
| Lock / Control ACL 狀態 | `.lock` 由 PID `4108` 持有；`agent-control` ACL 僅限 `SYSTEM`/`Administrators`/`TESTPC\testuser`；`ipc-control status` 正常 | **PASS** |
| 原 Scheduled Task | `DevSpaceUltra_LocalAgent` (`Running`, `LastTaskResult=267009`) 指向 `devspace-ultra-983bce1`；`DevSpaceUltra_HealthMonitor` 未安裝 | **PASS** |

---

## 3. 正式 Release 建立、優雅停止與排程切換 (Build, Graceful Stop & Switch)

1. **獨立新版 Release 建立與一致性驗證**：
   - 建立全新獨立目錄：`C:\Users\testuser\AppData\Local\devspace-ultra-df8152f`
   - 精確鎖定 HEAD：`df8152f8fef9a6375f202b006ee3e0c3d9ee23cf`
   - 於 `vnext`（`win32/arm64 v24.18.0`）執行 `npm ci --ignore-scripts --no-audit --no-fund` 與 `npm run build`。
   - `git diff --exit-code -- dist/local-agent/client.js dist/cli/agent-cli.js dist/cloudflare/gateway-durable-object.js` -> **Exit Code `0`**；`git diff --ignore-cr-at-eol --stat` -> **空輸出**（全量 `dist/` 語義零差異）。
2. **保留原版與唯讀設定**：
   - 保留 `C:\Users\testuser\AppData\Local\devspace-ultra-983bce1` 作為本機回滾目標。
   - 沿用 `C:\Users\testuser\AppData\Local\devspace-ultra-config` 之 `.env`（`AGENT_ID=win11-arm64-node2`、`ALLOW_RAW_SHELL=false`）與 3 專案唯讀 `projects.json`。
3. **既有 Scheduled Task 備份與優雅停止 (`983bce1`)**：
   - 備份至 `C:\Users\testuser\AppData\Local\devspace-ultra-backups\pre-df8152f-20261203\`（原 `DevSpaceUltra_LocalAgent.xml`、`service-config-983bce1.json`、`version-info.json`）。
   - 執行原版 `devspace-ultra-983bce1\vnext\scripts\windows\stop-agent.ps1` -> **Exit Code `0`**；驗證殘留程序 `0`、殘留 `.lock` `0`、排程狀態回復 `Ready`（`LastTaskResult=0`），DO `audit_logs` 記錄 `AGENT_DISCONNECT` (`code=1000`, `"Agent shutting down gracefully"`)。
4. **更新 `service-config.json` 與 Scheduled Task 並啟動**：
   - 依 `WINDOWS_SERVICE_SOP.md` 寫入 BOM-free UTF-8 `service-config.json`，並以 `service-config.js` 驗證輸出。
   - 執行新版 `register-agent-task.ps1 -ReplaceExisting`；切換前後脫敏對照見 [`evidence/raw-logs/f09e-ws2-task-pre-switch.sanitized.xml`](evidence/raw-logs/f09e-ws2-task-pre-switch.sanitized.xml)、[`evidence/raw-logs/f09e-ws2-task-post-switch.sanitized.xml`](evidence/raw-logs/f09e-ws2-task-post-switch.sanitized.xml) 與回滾清單 [`evidence/raw-logs/f09e-ws2-rollback-readiness.json`](evidence/raw-logs/f09e-ws2-rollback-readiness.json)。
   - 執行新版 `start-agent.ps1`：`Launcher PID 47380`、`Daemon PID 49664`、`Agent PID 39340`、`Lock Owner Verified: True`。
   - 執行 `check-status.ps1`：第 3 次輪詢確認 `[GATEWAY_ACK_RECENT] 2026-12-03T04:06:49.894Z | Age: 3665 ms`（`EXIT=0`）。

---

## 4. 唯讀 MCP 功能與權限不變驗證 (Read-Only MCP Verification)

原始紀錄見 [`evidence/raw-logs/f09e-ws2-readonly-mcp-verification.log`](evidence/raw-logs/f09e-ws2-readonly-mcp-verification.log)：

- **Gateway 公開與防護面**：`GET /health` `200`、OAuth discovery 端點 `200`、未授權 `POST /mcp` 回傳 `HTTP 401`（fail-closed）。
- **Gateway DO 註冊能力**：`win11-arm64-node2` 的 `capabilitiesJson` 維持嚴格 8 項唯讀能力（`local:list_projects`, `local:project_status`, `local:git_status`, `local:read_file`, `local:list_directory`, `local:find_files`, `local:search_text`, `local:find_repositories`），無任何寫入或執行能力。
- **本機 `TaskExecutor` 實證（`projects.json` + `ALLOW_RAW_SHELL=false`）**：
  - 3 個專案（`mcp-newpc-smoke`、`sandbox`、`astor-tuneup-nextgen`）權限皆為 `{read: true, write: false, test: false, build: false, hostExecution: false}`。
  - 正向唯讀測試（`local:list_projects`、`local:project_status`、`local:list_directory`、`local:find_files`、`local:git_status`、`local:read_file`）全數成功。
  - 負向越權與路徑逃逸測試（`local:write_file` / `local:patch_file` / `local:create_directory` -> `LOCAL_PROJECT_WRITE_FORBIDDEN`；`local:run_tests` / `local:build_project` -> `LOCAL_PROJECT_PERMISSION_DENIED`；`local:raw_shell` -> `RAW_SHELL_DENIED`；`../../.env` -> `LOCAL_PROJECT_PATH_ESCAPE`）全數 fail-closed 拒絕。
  - *(註：依最小權限原則，Workstation-2 本機僅持有裝置憑證 `AGENT_TOKEN`，未存放可發起 `/mcp` 之 `CLIENT_TOKEN` 或 `ADMIN_SECRET`。)*

---

## 5. 30 分鐘正式環境穩定性驗收

原始紀錄見 [`evidence/raw-logs/f09e-ws2-30m-soak.log`](evidence/raw-logs/f09e-ws2-30m-soak.log) 與 [`evidence/raw-logs/f09e-cloudflare-do-verification.log`](evidence/raw-logs/f09e-cloudflare-do-verification.log)：

| Checkpoint | Local UTC | Daemon / Worker PID | Uptime (ms) | `check-status.ps1` / IPC ACK | DO `WS2` Status | DO `WS1` Status | Active Tasks |
|---|---|---|---|---|---|---|---|
| Initial | `04:06:51Z` | `49664` / `39340` | `17,356` | `HEARTBEAT_ACK` (`age=3665ms`) | `online` | `online` | `0` |
| T+2.1m | `04:08:42Z` | `49664` / `39340` | `128,207` | `HEARTBEAT_ACK` (`age=4573ms`) | — | — | `0` |
| T+11.4m | `04:17:56Z` | `49664` / `39340` | `682,712` | `HEARTBEAT_ACK` (`age=7984ms`) | `online` (`1796271480793`) | `online` (`1796271474385`) | `0` |
| T+21.6m | `04:28:11Z` | `49664` / `39340` | `1,297,646` | `HEARTBEAT_ACK` (`age=2282ms`) | `online` (`1796272091346`) | `online` (`1796272094969`) | `0` |
| Final T+32.9m | `04:39:29Z` | `49664` / `39340` | `1,975,478` | `HEARTBEAT_ACK` (`04:39:31.834Z`, `EXIT=0`) | `online` (`1796272771713`) | `online` (`1796272775762`) | `0` |

### 驗收與審計觀察
- **雙機皆 Online 且無重啟**：`Workstation-2`（Launcher `47380` / Daemon `49664` / Worker `39340`）全程 **32.9 分鐘**零重啟（`consecutiveRapidExits = 0`、`lastExitClassification = null`、`.recovery-budget.json` 未產生），`Workstation-1` 全程維持 `online` 且未受修改。
- **無縫傳輸重連與 Watchdog 觀察**：於 `1796271050474` 發生 1 次暫態傳輸切換，同一 Worker `39340` 由 IPv6 `:50904` 無縫重連至 IPv4 `192.168.183.243:58469 -> 172.67.136.236:443`（DO 記錄 1 筆 `AGENT_SESSION_SUPERSEDED`，零進程重啟、零 `POLICY_REJECTED`）；舊 socket `a4ccf3cf` 於關閉前（`1796272092220`）觸發 `35` 筆 DO watchdog `SESSION_FENCED_REJECT`（`source="watchdog"`）審計噪音，待該舊 socket 關閉後（`T+21.6m` 至 `T+32.9m`）審計日誌保持完全安靜，活躍 Session 全程健康。
- **Health Monitor**：`monitor-agent-health.js` 語法檢查通過（`EXIT=0`），`DevSpaceUltra_HealthMonitor` 維持未安裝。
