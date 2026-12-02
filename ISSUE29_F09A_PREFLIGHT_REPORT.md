# DevSpace Ultra vNext — F09-A Preflight Verification & Deployment Audit Report

- **Repository**: `h104651/devspace-ultra`
- **Issue / PR**: Issue #29 / PR #30 (`fix/vnext-issue-29-session-recovery`)
- **Approved Candidate HEAD**: `c8b1359e661f357e06f1adbe6baaf2a030fa7de2`
- **Production Baseline (`origin/main`)**: `983bce1afe10c996632320c9a45a5573fdb71090`
- **Evidence Branch**: `evidence/issue29-arm64-acceptance`
- **Execution Host**: `Workstation-2` (`win32/arm64`, Windows 11 Pro `10.0.28000`)
- **Audit Timestamp (Local)**: `2026-12-02T19:59+08:00`
- **Overall Deployment Gate Verdict**: **NO-GO / PREFLIGHT BLOCKED**

---

## 1. 執行邊界與分工聲明 (Scope & Safety Compliance)

1. **由 Workstation-2 執行 F09-A 唯讀預檢**：未停止、未重啟 Workstation-2 正式背景 Agent；未修改任何正式環境資源、R2 Bucket、Durable Object、OAuth 設定或 Git 正式分支（`main`、PR #28、PR #30）。
2. **Workstation-1 沿用 F08 已審查證據**：本輪不操作 Workstation-1 本機；沿用已於 `evidence/issue29-arm64-acceptance`（`0e2532b` / `aec5801`）審查通過之 F08 RCA 與驗收證據，待正式更新前再重新確認 Workstation-1 即時狀態。
3. **零擴權原則**：缺少管理員憑證（`ADMIN_SECRET`、Cloudflare API Token / Account ID、Cloudflare Plugin 登入授權）之項目一律明確標示 **`BLOCKED`**，不嘗試繞過、不讀取或輸出本機 `.env` / 憑證檔內容。

---

## 2. 預檢項目總覽 (Preflight Matrix)

| Check Area | Execution Mode | Result | Evidence / Blocker |
|---|---|---|---|
| **Workstation-2 正式服務基線與零影響驗證** | Live read-only (WS2) | **PASS** | `DevSpaceUltra_LocalAgent` 維持 `Running`，PIDs `19008` / `24320` / `4108` 自 `2026-11-27 12:01:37+08:00` 起未重啟，TCP `:443` `Established` |
| **Workstation-1 本機 RCA 與驗收證據** | Reused F08 (Pending live recheck) | **REUSED (PENDING PRE-UPGRADE RECHECK)** | 沿用 `WORKSTATION1_OFFLINE_RCA_2026-12-02.md` 與 F08 ARM64 驗收（`668/668`）；更新前須重查 WS1 即時狀態 |
| **Production Task Inventory (`inventory:tasks`)** | Live CLI + unauth API probe | **BLOCKED** | 本機無 `ADMIN_SECRET`：`inventory-tasks.ts` 回傳 `Exit Code 2` (`[PREFLIGHT BLOCKED]`)；未授權 `GET /admin/tasks?view=inventory` 回傳 `HTTP 401` (fail-closed) |
| **Cloudflare Gateway 公開端點探測** | Live HTTP read-only | **PASS** | `/health` (`HTTP 200 {"ok":true}`)、OAuth discovery (`HTTP 200`, 含 `local:read`/`local:write`)、未授權 `POST /mcp` (`HTTP 401` + `WWW-Authenticate`) |
| **Cloudflare Gateway 管理面 / DO Data Studio / Worker 日誌** | Live auth check | **BLOCKED** | 無 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`、無 `.wrangler`/`.cf` 登入態，且 `cloudflare_cloudflare` plugin 尚未登入 |
| **Rollback Version 驗證** | GitHub CI history + Live check | **BLOCKED (Historical CI ID Recorded)** | 歷史 CI `Run 45761859495` (`2026-11-26`, `main@983bce1`) 曾部署 Version ID `47035760-9a78-4027-be86-b9a57870aee1`；但**現網即時生效版本與 secret bindings 尚未於 Cloudflare 實證 (`BLOCKED`)** |
| **GitHub 部署前清查（PR / 門禁 / CI / Diff）** | Live `gh` CLI + `git` read-only | **PARTIAL / NO-GO** | `vNext CI` (`46832165179`) PASS、`deploy-production` SKIPPED、無敏感檔案；Root `CI` (`46832166362`) `8/9` PASS、`macos-latest / Node 24.x` `CANCELLED`；PR #30 仍為 `DRAFT` |

---

## 3. Workstation-2 正式服務基線與零影響驗證 (Read-Only)

於 `2026-12-02T19:59:19+08:00` 擷取（[`evidence/raw-logs/f09a-ws2-baseline-and-non-impact.log`](evidence/raw-logs/f09a-ws2-baseline-and-non-impact.log)）：

| Surface | F08 Baseline (`17:30+08:00`) | F09-A Post-Audit (`19:59+08:00`) | Status |
|---|---|---|---|
| Scheduled Task `DevSpaceUltra_LocalAgent` | `Running`, `LastRunTime=2026-11-27T12:01:37+08:00`, `LastTaskResult=267009` | `Running`, `LastRunTime=2026-11-27T12:01:37+08:00`, `LastTaskResult=267009` | **Unchanged** |
| Launcher (`wscript.exe`) | PID `19008` (Parent `2884`), `launch-daemon.vbs` | PID `19008` (Parent `2884`), `launch-daemon.vbs` | **Unchanged** |
| Daemon (`agent-daemon.js`) | PID `24320` (Parent `19008`), `devspace-ultra-983bce1` | PID `24320` (Parent `19008`), `devspace-ultra-983bce1` | **Unchanged** |
| Worker (`agent-cli.js`) | PID `4108` (Parent `24320`), `devspace-ultra-983bce1` | PID `4108` (Parent `24320`), `devspace-ultra-983bce1` | **Unchanged** |
| Outbound TCP `:443` (PID `4108`) | `Established` | `Established` (`192.168.183.243:60229 -> 104.21.73.12:443`) | **Online** |
| `~/.devspace-ultra` | `agent-control`, `agent-locks` (`2026-11-27 12:01:38`) | Identical timestamps (`2026-11-27 12:01:38`) | **Unchanged** |
| `AppData\Local\devspace-ultra-config` | `.env` (`526 B`), `projects.json` (`2181 B`), `logs\agent-daemon.log` (`4226 B`) | Identical byte sizes & `LastWriteTime` | **Unchanged** |
| `service-config.json` (非機密路徑組態) | `devspace-ultra-983bce1\vnext` -> `devspace-ultra-config` | Identical (`2026-11-26 08:43:11`, `maxRapidRestarts=5`, `shutdownTimeoutMs=10000`) | **Unchanged** |

---

## 4. Workstation-1 沿用證據摘要 (Reused F08 Evidence)

依指示沿用已審查通過之 Workstation-1 F08 證據，本輪未對 Workstation-1 執行遠端或本機變更：

- **離線 RCA**：[`evidence/rca/WORKSTATION1_OFFLINE_RCA_2026-12-02.md`](evidence/rca/WORKSTATION1_OFFLINE_RCA_2026-12-02.md) 與 [`evidence/rca/agent-daemon-prod-2026-12-02.sanitized.log`](evidence/rca/agent-daemon-prod-2026-12-02.sanitized.log)
  - Workstation-1 於 `2026-12-02 15:22:32+08:00` 因 `1008 / Session fenced` 觸發 `983bce1` 舊版 `POLICY_REJECTED`（`code=12`）與 Daemon fail-closed exit `0` 而靜默離線；無殘留 `.lock`、無進行中變異任務本地錯誤記錄。
- **ARM64 驗收**：[`ISSUE29_ARM64_ACCEPTANCE_REPORT.md`](ISSUE29_ARM64_ACCEPTANCE_REPORT.md)、[`ISSUE29_ARM64_REALTIME_VERIFICATION_REPORT.md`](ISSUE29_ARM64_REALTIME_VERIFICATION_REPORT.md)、[`ISSUE29_ARM64_PRODUCTION_NON_IMPACT.md`](ISSUE29_ARM64_PRODUCTION_NON_IMPACT.md)
  - 合計 `668/668` 通過（含真實壁鐘 `30m` 穩定重設、`60/120/300s` 冷卻鏈與 `5m` 健康監控告警）。
- **正式更新前閘門**：實際合併並執行金絲雀升級前，仍須重新確認 Workstation-1 即時程序、排程工作與鎖定狀態。

---

## 5. Production Task Inventory（`BLOCKED`）

1. 於隔離檢出 `C:\project\MCP\devspace-ultra-ws2\vnext`（鎖定於 `c8b1359e`）執行唯讀盤點工具（未注入任何憑證）：
   - 指令：`npx --no-install ts-node scripts/inventory-tasks.ts`
   - 結果：`EXIT_CODE=2`，輸出 `[PREFLIGHT BLOCKED] Missing ADMIN_SECRET.`，判定 `NO-GO until verified`。
2. 探測未授權遠端管理端點 `GET https://devspace-ultra-gateway.abdul-hsu.workers.dev/admin/tasks?view=inventory&backend=local&status=active&limit=1000&offset=0`：
   - 結果：`HTTP 401`（確認管理介面維持 fail-closed）。
3. **解除阻斷所需動作**：由持有正式 `ADMIN_SECRET` 之授權操作員執行：
   ```powershell
   npm run inventory:tasks -- --gateway-url https://devspace-ultra-gateway.abdul-hsu.workers.dev --admin-secret "<PROD_ADMIN_SECRET>"
   ```
   若遠端端點（目前推論為 `983bce1`）回傳 `LEGACY_ENDPOINT_DETECTED`（Exit Code `2`），須改由 Cloudflare Durable Objects Data Studio 針對單例 `global-gateway-singleton-recovery-20260910` 執行唯讀 SQL 查詢 `tasks`（以 `taskId`、`leaseJson`、`attemptsJson` 盤點 `backend = 'local'` 活躍任務）。

---

## 6. Cloudflare Gateway 與 Rollback Version 清查

### A. 公開端點唯讀探測（PASS）
原始紀錄見 [`evidence/raw-logs/f09a-task-inventory-and-gateway-probes.log`](evidence/raw-logs/f09a-task-inventory-and-gateway-probes.log)：
- `GET /health` -> `HTTP 200` (`{"ok":true}`)
- `GET /.well-known/oauth-authorization-server` -> `HTTP 200`（`issuer`、`authorization_endpoint`、`token_endpoint`、`registration_endpoint` 正常）
- `GET /.well-known/oauth-protected-resource` 與 `/.well-known/oauth-protected-resource/mcp` -> `HTTP 200`（`scopes_supported` 含 `local:read`、`local:write`、`local:test`、`swarm:dispatch` 等 11 項）
- 未授權 `POST /mcp` -> `HTTP 401` 且附帶 `WWW-Authenticate: Bearer resource_metadata="https://devspace-ultra-gateway.abdul-hsu.workers.dev/.well-known/oauth-protected-resource/mcp"`

### B. Cloudflare 管理憑證與即時狀態（`BLOCKED`）
- 本機檢查（僅檢查環境變數名稱與設定檔是否存在，未讀取任何值）：
  - `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` / `WRANGLER_*` / `ADMIN_SECRET` 環境變數：**不存在**。
  - `wrangler` / `cf` CLI 於 PATH：**未安裝**；`%APPDATA%\.wrangler`、`%USERPROFILE%\.wrangler`、`%USERPROFILE%\.cf`：**皆不存在**。
  - Installed Plugin `cloudflare`（`cloudflare_cloudflare` MCP server）：**未登入**（需使用者於對話卡片登入授權）。
- 因此下列 Cloudflare 項目全部標示 **`BLOCKED`**：
  1. 現網 `devspace-ultra-gateway` 目前實際生效之完整 Worker Version ID（live check）。
  2. Rollback Target 之現網 Secret Bindings 語意與有效性驗證（`ADMIN_SECRET`、`MASTER_SECRET` 等不得更動）。
  3. Durable Object `GatewayDurableObject` 實例 `global-gateway-singleton-recovery-20260910` 之 Data Studio 活躍任務清查。
  4. `2026-12-01T08:30:29Z` 與 `2026-12-02T07:22:32Z` Workstation-1 觸發 `1008 Session fenced` 之 Cloudflare Worker / DO 即時日誌關聯分析。

### C. Rollback Version 歷史 CI 紀錄與 Schema 相容性（供後續 Cloudflare 實證比對）
- **歷史 CI 部署紀錄（非現網即時實證）**：GitHub Actions `vNext CI & Production Deploy` 最後一次 `workflow_dispatch` 正式部署為 `Run 45761859495`（`2026-11-26T05:28:47Z`，`main@983bce1afe10c996632320c9a45a5573fdb71090`），Job `139714119025`（`Deploy existing production Worker`）輸出：
  - `Current Version ID: 47035760-9a78-4027-be86-b9a57870aee1`
- **已排除之舊版目標**：歷史文件 `vnext/docs/reviews/connection-lifecycle-2026-11-24/DEPLOYMENT_AND_ROLLBACK.md` 明確記載 `bdc28ad2-e9ab-4383-bdc8-96511c13faca` 早於 `ADMIN_SECRET` 輪替，**不得作為回滾目標**。
- **PR #30 Schema / Migration 不變性**：`vnext/wrangler.toml` 維持唯一 `[[migrations]]`（`tag = "v1"`, `new_sqlite_classes = ["GatewayDurableObject"]`），`vnext/src/cloudflare/gateway-durable-object.ts` 僅調整 `hydrateSessionAuthority` 錯誤 fail-closed 與新增 `sessionFenceReason()`，未改動 SQLite DDL，維持與 `983bce1` 雙向資料相容。
- **待辦確認**：正式部署前，必須由具權限人員於 Cloudflare 實測確認目前現網 active version 是否確為 `47035760-9a78-4027-be86-b9a57870aee1`（其間無未記錄手動部署），並確認回滾目標之 Secret Bindings 完整。

---

## 7. GitHub 部署前清查 (Pre-Deployment Audit)

原始紀錄見 [`evidence/raw-logs/f09a-github-ci-and-predeploy-audit.log`](evidence/raw-logs/f09a-github-ci-and-predeploy-audit.log)：

1. **分支與 PR 狀態**：
   - `origin/main`：`983bce1afe10c996632320c9a45a5573fdb71090`（未更動）。
   - PR #30（`fix/vnext-issue-29-session-recovery` -> `main`）：HEAD `c8b1359e661f357e06f1adbe6baaf2a030fa7de2`，狀態 `OPEN`、`isDraft: true`、`mergeable: MERGEABLE`、`mergeStateStatus: UNSTABLE`（因 Root `CI` 有 1 個取消工作）、`reviewDecision: ""`（尚未完成正式 Approve）。
   - PR #28（`feat/vnext-local-development-capabilities`）：HEAD `bdec75125331829f26dd24a7740a4f6de7ece17f`，`OPEN`、`DRAFT`（完全未碰觸）。
   - `main` 分支保護設定：`HTTP 404 Branch not protected`（提醒：雖無 GitHub Branch Protection，仍須嚴格遵守人工審查後再 Merge）。
2. **PR #30 變更範圍與機密衛生**：
   - `git diff --stat 983bce1..c8b1359`：共 `19` 個檔案（`+1056 / -46`），僅涵蓋 `.github/workflows/vnext-ci.yml` 與 `vnext/**`；**0 個根目錄套件／安裝腳本檔案受影響，0 個 `.env` / 金鑰 / `service-config.json` 檔案混入**。
   - `vnext/dist` 三個熱修復編譯產物（`dist/local-agent/client.js`、`dist/cli/agent-cli.js`、`dist/cloudflare/gateway-durable-object.js`）與 `tsc` 輸出零差異（`git diff --exit-code` = `0`）。
3. **部署門禁與 GitHub Actions Secrets**：
   - `.github/workflows/vnext-ci.yml` 之 `deploy-production` 具備完整門禁：須同時滿足 `github.event_name == 'workflow_dispatch'`、`github.ref == 'refs/heads/main'`、`inputs.deploy_production == true`、`inputs.preflight_inventory_confirmed == true`、`inputs.target_commit_sha == GITHUB_SHA`（40 字元 hex）、且 `needs: [verify-vnext, verify-vnext-windows]`。
   - PR #30 執行 `46832165179` 中，`deploy-production`（`143292531362`）確實為 `SKIPPED`。
   - `gh secret list` 確認 `CLOUDFLARE_ACCOUNT_ID` 與 `CLOUDFLARE_API_TOKEN` 自 `2026-09-04` 起已設定於 Repository Secrets（未讀取其值）。
4. **CI 執行結果清查**：
   - **`vNext CI & Production Deploy`（Run `46832165179`）**：**PASS**
     - `verify-vnext`（`143291680325`）：`success`（含編譯產物一致檢查、`npm test`、及 `wrangler@4.129.0 deploy --dry-run` 輸出 `Total Upload: 487.26 KiB / gzip: 97.77 KiB`，綁定 `GATEWAY_DO`、`ARTIFACTS_R2` 與 6 項 `R2_*` 變數）。
     - `vNext Windows native service verification`（`143291679705`）：`success`。
     - `Deploy Cloudflare production`（`143292531362`）：`skipped`。
   - **Root `CI`（Run `46832166362`）**：**8/9 PASS, 1 CANCELLED**
     - 通過：`ubuntu-latest`（Node `22.19.0`, `24.x`, `26.x`）、`windows-latest`（Node `22.19.0`, `24.x`, `26.x`）、`macos-latest`（Node `22.19.0`, `26.x`）。
     - 異常：`macos-latest / Node 24.x`（Job `143356111144`）於 `09:27:43Z -> 09:42:45Z`（約 15m02s）遭 `cancelled`，且 log 回傳 `HTTP 404 BlobNotFound`。此現象與 `main@983bce1` 先前 Run `45645064258` 中三個 `macos-latest` 任務均於 ~15m02s 被取消相同，屬 macOS Runner 逾時／取消，並非測試斷言失敗，但仍列為部署前須解決或正式簽署豁免（Waiver）之項目。

---

## 8. 放行前剩餘阻斷條件 (Remaining Gates for GO)

在以下所有項目完成前，正式環境維持 **NO-GO / PREFLIGHT BLOCKED**：

1. **Production Task Inventory 完成（`ADMIN_SECRET` / DO Data Studio）**：確認活躍本機任務數與零未指派風險。
2. **Cloudflare 現網版本與 Rollback Target 實證**：登入 Cloudflare 驗證現網 active version（核對是否為 `47035760-9a78-4027-be86-b9a57870aee1`）、確認 Secret Bindings，並補查 Workstation-1 `2026-12-01` / `2026-12-02` `Session fenced` DO 日誌。
3. **Root CI `macos-latest / Node 24.x` 處置**：重跑通過或由審查者記錄明確 Waiver（說明 PR #30 僅更動 `vnext/**` 與 `.github/workflows/vnext-ci.yml`）。
4. **Workstation-1 即時狀態重查**：於升級切換前再次確認 Workstation-1 本機狀態。
5. **PR #30 審查、合併與單次授權部署**：將 PR #30 由 `DRAFT` 轉為 Ready、完成審查核准並合併至 `main` 後，按 **Gateway 先行 -> Workstation-1 金絲雀 -> Workstation-2** 順序執行；不停止或改動現行未授權的任何正式環境。

---

## 9. 證據交付索引 (Delivered Artifacts on `evidence/issue29-arm64-acceptance`)

- [`ISSUE29_F09A_PREFLIGHT_REPORT.md`](ISSUE29_F09A_PREFLIGHT_REPORT.md)
- [`ISSUE29_F09A_PREFLIGHT_RESULTS.json`](ISSUE29_F09A_PREFLIGHT_RESULTS.json)
- [`evidence/raw-logs/f09a-task-inventory-and-gateway-probes.log`](evidence/raw-logs/f09a-task-inventory-and-gateway-probes.log)
- [`evidence/raw-logs/f09a-github-ci-and-predeploy-audit.log`](evidence/raw-logs/f09a-github-ci-and-predeploy-audit.log)
- [`evidence/raw-logs/f09a-ws2-baseline-and-non-impact.log`](evidence/raw-logs/f09a-ws2-baseline-and-non-impact.log)
