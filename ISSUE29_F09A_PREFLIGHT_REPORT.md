# DevSpace Ultra vNext — F09-A Preflight Verification & Deployment Audit Report

- **Repository**: `h104651/devspace-ultra`
- **Issue / PR**: Issue #29 / PR #30 (`fix/vnext-issue-29-session-recovery`)
- **Approved Candidate HEAD**: `c8b1359e661f357e06f1adbe6baaf2a030fa7de2`
- **Production Baseline (`origin/main`)**: `983bce1afe10c996632320c9a45a5573fdb71090`
- **Evidence Branch**: `evidence/issue29-arm64-acceptance`
- **Execution Host**: `Workstation-2` (`win32/arm64`, Windows 11 Pro `10.0.28000`)
- **Audit Timestamps (Local)**: Initial pass `2026-12-02T19:59+08:00`; Cloudflare Live Follow-up `2026-12-03T09:36+08:00` (after operator authorized `cloudflare` plugin sign-in)
- **Overall Deployment Gate Verdict**: **NO-GO (Cloudflare & Task Inventory Cleared; Pending PR/CI/WS1 Recheck)**

---

## 1. 執行邊界與分工聲明 (Scope & Safety Compliance)

1. **由 Workstation-2 執行 F09-A 唯讀預檢**：未停止、未重啟 Workstation-2 正式背景 Agent；未修改任何正式環境資源、R2 Bucket、Durable Object、OAuth 設定或 Git 正式分支（`main`、PR #28、PR #30）。
2. **Workstation-1 沿用 F08 已審查證據**：本輪不操作 Workstation-1 本機；沿用已於 `evidence/issue29-arm64-acceptance`（`0e2532b` / `aec5801`）審查通過之 F08 RCA 與驗收證據，待正式更新前再重新確認 Workstation-1 即時狀態。
3. **零擴權與唯讀授權邊界**：第一輪因 Workstation-2 本機無 `ADMIN_SECRET` 與 Cloudflare 憑證，正確標示 `BLOCKED`；經使用者透過 `cloudflare` plugin 登入授權（`abdul.hsu.hk@gmail.com`）後，僅執行唯讀 Cloudflare API 與 DO `SELECT` 查詢（`rows_written=0`），未存取任何機密值或執行任何寫入。

---

## 2. 預檢項目總覽 (Preflight Matrix)

| Check Area | Execution Mode | Result | Evidence / Remaining Gate |
|---|---|---|---|
| **Workstation-2 正式服務基線與零影響驗證** | Live read-only (WS2) | **PASS** | `DevSpaceUltra_LocalAgent` 維持 `Running`，PIDs `19008` / `24320` / `4108` 自 `2026-11-27 12:01:37+08:00` 起未重啟，TCP `:443` `Established` |
| **Workstation-1 本機 RCA 與驗收證據** | Reused F08 (Pending live recheck) | **REUSED (PENDING PRE-UPGRADE RECHECK)** | 沿用 `WORKSTATION1_OFFLINE_RCA_2026-12-02.md` 與 F08 ARM64 驗收（`668/668`）；更新前須重查 WS1 即時狀態 |
| **Production Task Inventory (DO SQLite Live)** | Live Cloudflare DO `query/v2` (`rows_written=0`) | **PASS (0 Active / 0 Quarantined)** | 直接查詢正式單例 `global-gateway-singleton-recovery-20260910` `tasks` 表：**`0` 筆活躍任務**（`totalActiveLocal=0`, `totalQuarantined=0`）；本地未持 `ADMIN_SECRET` 時 `inventory:tasks` 維持 fail-closed `Exit Code 2` (`HTTP 401`) |
| **Cloudflare Gateway 公開與管理面驗證** | Live HTTP + Cloudflare API | **PASS** | `/health` `200`、OAuth discovery `200`、未授權 `POST /mcp` `401`；DO `audit_logs` 與 Workers Observability 已補齊 WS1 `Session fenced` 關聯紀錄 |
| **Rollback Version 與 Bindings 實證** | Live Cloudflare Deployments / Versions API | **PASS** | 現網 `100%` 生效部署為 Deployment `df5ca89a-9e6e-4479-9602-25eb9096a22e`，**Version ID `47035760-9a78-4027-be86-b9a57870aee1`（`#102`, `2026-11-26`）**，與 `main@983bce1` 完全一致；Secret bindings (`ADMIN_SECRET`, `KAGGLE_API_TOKEN`, `MASTER_SECRET`) 與資源綁定完整 |
| **GitHub 部署前清查（PR / 門禁 / CI / Diff）** | Live `gh` CLI + `git` read-only | **NO-GO (Gates Remaining)** | `vNext CI` (`46832165179`) PASS、`deploy-production` SKIPPED、無敏感檔案；但 Root `CI` (`46832166362`) `macos-latest / Node 24.x` `CANCELLED`、PR #30 仍為 `DRAFT` 且尚未 Approve |

---

## 3. Workstation-2 正式服務基線與零影響驗證 (Read-Only)

原始紀錄見 [`evidence/raw-logs/f09a-ws2-baseline-and-non-impact.log`](evidence/raw-logs/f09a-ws2-baseline-and-non-impact.log)：

| Surface | F08 Baseline (`2026-12-02 17:30+08:00`) | F09-A Audit (`2026-12-02 19:59+08:00` & `2026-12-03 09:37+08:00`) | Status |
|---|---|---|---|
| Scheduled Task `DevSpaceUltra_LocalAgent` | `Running`, `LastRunTime=2026-11-27T12:01:37+08:00`, `LastTaskResult=267009` | `Running`, `LastRunTime=2026-11-27T12:01:37+08:00`, `LastTaskResult=267009` | **Unchanged** |
| Launcher (`wscript.exe`) | PID `19008` (Parent `2884`), `launch-daemon.vbs` | PID `19008` (Parent `2884`), `launch-daemon.vbs` | **Unchanged** |
| Daemon (`agent-daemon.js`) | PID `24320` (Parent `19008`), `devspace-ultra-983bce1` | PID `24320` (Parent `19008`), `devspace-ultra-983bce1` | **Unchanged** |
| Worker (`agent-cli.js`) | PID `4108` (Parent `24320`), `devspace-ultra-983bce1` | PID `4108` (Parent `24320`), `devspace-ultra-983bce1` | **Unchanged** |
| Outbound TCP `:443` (PID `4108`) | `Established` | `Established` (`192.168.183.243:60229 -> 104.21.73.12:443`) | **Online** |
| `~/.devspace-ultra` & `devspace-ultra-config` | `agent-control`/`agent-locks` (`2026-11-27 12:01:38`), `.env`/`projects.json`/`logs` | Identical byte sizes & `LastWriteTime` | **Unchanged** |

---

## 4. Workstation-1 沿用證據摘要 (Reused F08 Evidence)

- **離線 RCA**：[`evidence/rca/WORKSTATION1_OFFLINE_RCA_2026-12-02.md`](evidence/rca/WORKSTATION1_OFFLINE_RCA_2026-12-02.md) 與 [`evidence/rca/agent-daemon-prod-2026-12-02.sanitized.log`](evidence/rca/agent-daemon-prod-2026-12-02.sanitized.log)
- **ARM64 驗收**：[`ISSUE29_ARM64_ACCEPTANCE_REPORT.md`](ISSUE29_ARM64_ACCEPTANCE_REPORT.md)、[`ISSUE29_ARM64_REALTIME_VERIFICATION_REPORT.md`](ISSUE29_ARM64_REALTIME_VERIFICATION_REPORT.md)、[`ISSUE29_ARM64_PRODUCTION_NON_IMPACT.md`](ISSUE29_ARM64_PRODUCTION_NON_IMPACT.md)（`668/668` 通過）
- **正式更新前閘門**：實際合併並執行金絲雀升級前，須重新確認 Workstation-1 即時程序、排程工作與鎖定狀態。

---

## 5. Production Task Inventory（Live DO SQLite 實證通過）

原始紀錄見 [`evidence/raw-logs/f09a-task-inventory-and-gateway-probes.log`](evidence/raw-logs/f09a-task-inventory-and-gateway-probes.log) 與 [`evidence/raw-logs/f09a-cloudflare-api-and-do-inventory.log`](evidence/raw-logs/f09a-cloudflare-api-and-do-inventory.log)：

1. **HTTPS Admin CLI 邊界（本地未持 `ADMIN_SECRET`）**：
   - 執行 `npx --no-install ts-node scripts/inventory-tasks.ts` 回傳 `EXIT_CODE=2`（`[PREFLIGHT BLOCKED] Missing ADMIN_SECRET.`）；未授權 `GET /admin/tasks?view=inventory` 回傳 `HTTP 401`（fail-closed）。
2. **Cloudflare Durable Objects SQLite Query API 實證（`rows_written=0`）**：
   - 針對 Namespace `c287b91a8f0c4e5c8b2382f2162143b9`（`devspace-ultra-gateway_GatewayDurableObject`）單例 `global-gateway-singleton-recovery-20260910`（DO ID `309a744cd06c3d99968da020b8bae993a03052fb4b17087fd36fdad01e0499cf`）執行唯讀 SQL：
     - **活躍任務盤點（`status IN ('queued','claimed','acknowledged','running','retrying')`）**：**`0` 筆**（`totalActiveLocal = 0`, `totalTargeted = 0`, `totalQuarantined = 0`）。
     - **歷史任務總計**：`600` 筆皆為終態（`local`: `542 succeeded`, `33 failed`, `8 cancelled`; `kaggle`: `13 succeeded`, `2 failed`; `browser`: `1 cancelled`; `swarm`: `1 cancelled`）。
     - **`tasks` Schema**：已包含 `targetDeviceId`、`attemptsJson`、`activeAttemptId`、`externalRunJson`。
     - **`devices` 狀態（不含任何 tokenHash/密鑰欄位）**：
       - `win11-arm64-node2`（Workstation-2）：`status = "online"`，`lastHeartbeatAt = 1796261718557`（`2026-12-03T01:35:18.557Z`），`revokedAt = null`。
       - `win11-arm64-workstation`（Workstation-1）：`status = "offline"`，`lastHeartbeatAt = 1796196109292`（`2026-12-02T07:21:49.292Z`），`revokedAt = null`。

---

## 6. Cloudflare Gateway、Rollback Version 與 DO 事件關聯實證

### A. 公開端點唯讀探測（PASS）
- `GET /health` -> `HTTP 200` (`{"ok":true}`)
- `GET /.well-known/oauth-authorization-server`、`/.well-known/oauth-protected-resource`、`/.well-known/oauth-protected-resource/mcp` -> 皆 `HTTP 200`
- 未授權 `POST /mcp` -> `HTTP 401` + `WWW-Authenticate`

### B. 現網生效版本、Secret Bindings 與 Verified Rollback Target（PASS）
透過 Cloudflare Workers Deployments / Versions / Secrets API 實證：
- **現網生效 Deployment**：`df5ca89a-9e6e-4479-9602-25eb9096a22e`（`2026-11-26T05:30:59.195Z`, `wrangler`, `100%`）
- **現網生效 / Verified Rollback Target Version ID**：**`47035760-9a78-4027-be86-b9a57870aee1`**（Version `#102`），與 GitHub Actions `Run 45761859495`（`main@983bce1`）部署輸出 **100% 吻合**，確認 `2026-11-26` 後無任何未記錄手動部署。
- **版本序列核對**：
  - `#102` `47035760-9a78-4027-be86-b9a57870aee1`（`2026-11-26T05:30:58Z`）：現行 `983bce1` 基線（**核准回滾目標**）。
  - `#101` `ad0efac6-e29a-40fa-b2c2-7d044f0df778`（`2026-11-25T01:14:08Z`）：post-rotation 歷史版本。
  - `#100` `df129ec3-7980-42a6-ade7-3679a7859e6a`（`2026-11-24T05:40:29Z`）：`ADMIN_SECRET` 輪替版本。
  - `#99` `bdc28ad2-e9ab-4383-bdc8-96511c13faca`（`2026-11-24T04:53:33Z`）：pre-rotation 舊版（**明確排除，不得回滾**）。
- **Bindings 驗證**：`#102` 與 `#101` 均完整綁定 `ADMIN_SECRET`、`KAGGLE_API_TOKEN`、`MASTER_SECRET`（`secret_text`，僅核對名稱與型別）、`GATEWAY_DO`、`ARTIFACTS_R2` 與 6 項 `R2_*` 變數，`migration_tag = "v1"`。
- **PR #30 Schema 不變性**：`vnext/wrangler.toml` 維持 `v1` 單一 migration，SQLite DDL 零變動，可安全雙向相容與即時 `wrangler rollback --version-id 47035760-9a78-4027-be86-b9a57870aee1`。

### C. Workstation-1 `2026-12-02` `Session fenced` Cloudflare 實況關聯（補齊 F08 未決疑點）
從 DO `audit_logs` 與 Workers Observability 取得事件時間軸：
- `2026-12-02T06:08:19.161Z`：`AGENT_ERROR`（session `f7668cf2...`, `code=1006`, `Heartbeat timeout or revoked session`）-> `06:08:29.529Z` `AGENT_DISCONNECT`（`code=1000`, `Heartbeat timeout`）。
- `2026-12-02T07:21:45.938Z`：`AGENT_DISCONNECT`（session `94568219...`, `code=1006`, `WebSocket disconnected without sending Close frame.`）。
- `2026-12-02T07:21:49.129Z`：Worker/DO 收到 `GET /ws/agent`（stateless `outcome=canceled`, DO fetch `outcome=ok`）。
- `2026-12-02T07:21:49.255Z`：DO `alarm` 觸發。
- `2026-12-02T07:21:49.292Z`：Workers Observability 記錄 `Error handling WebSocket message in Durable Object: at GatewayDurableObject2.webSocketMessage (worker.js:11335:12)`。
- `2026-12-02T07:21:49.389Z`（97ms 後）：DO 關閉 session `bd997635-606b-42af-839c-633fe6d6e34e`，`AGENT_DISCONNECT` `code=1008`, `reason="Session fenced"`（對應本機 `983bce1` client 隨即 `exit 12`、daemon `exit 0` 靜默離線）。

---

## 7. GitHub 部署前清查 (Pre-Deployment Audit)

原始紀錄見 [`evidence/raw-logs/f09a-github-ci-and-predeploy-audit.log`](evidence/raw-logs/f09a-github-ci-and-predeploy-audit.log)：

1. **分支與 PR 狀態**：
   - `origin/main`：`983bce1afe10c996632320c9a45a5573fdb71090`；PR #28（`bdec7512`）未受影響。
   - PR #30（`c8b1359e661f357e06f1adbe6baaf2a030fa7de2`）：`OPEN`、`isDraft: true`、`mergeable: MERGEABLE`、`mergeStateStatus: UNSTABLE`、`reviewDecision: ""`。
   - `main` 分支保護：`HTTP 404 Branch not protected`（須以人工審查門禁嚴格把關）。
2. **PR #30 變更範圍與機密衛生**：
   - 共 `19` 檔（`+1056 / -46`），僅涵蓋 `.github/workflows/vnext-ci.yml` 與 `vnext/**`；`0` 根目錄檔案、`0` `.env`/機密檔，`vnext/dist` 三個編譯產物 `git diff --exit-code` = `0`。
3. **部署門禁與 Secrets**：
   - `.github/workflows/vnext-ci.yml` `deploy-production` 具備完整門禁（`workflow_dispatch` + `refs/heads/main` + `deploy_production` + `preflight_inventory_confirmed` + 40-char `target_commit_sha == GITHUB_SHA` + `needs: [verify-vnext, verify-vnext-windows]`），PR #30 Run `46832165179` 中確實為 `SKIPPED`。
   - `gh secret list` 確認 `CLOUDFLARE_ACCOUNT_ID` 與 `CLOUDFLARE_API_TOKEN` 已設定（自 `2026-09-04`）。
4. **CI 執行結果**：
   - `vNext CI & Production Deploy`（Run `46832165179`）：**PASS**（`verify-vnext` 含 `wrangler@4.129.0 deploy --dry-run` `487.26 KiB / gzip 97.77 KiB`；`verify-vnext-windows` PASS；`deploy-production` `SKIPPED`）。
   - Root `CI`（Run `46832166362`）：**8/9 PASS**，`macos-latest / Node 24.x`（`143356111144`）於 ~15m02s 被 `cancelled`（log `404`），與 `main@983bce1` 先前 Run `45645064258` macOS runner 逾時取消一致。

---

## 8. 放行前剩餘門禁條件 (Remaining Gates for GO)

Cloudflare 版本／回滾目標與 DO 活躍任務盤點皆已實證通過；正式合併與部署前仍須完成：
1. **Root `CI` `macos-latest / Node 24.x` 處置**：重跑通過或由審查者記錄明確 Waiver（PR #30 僅更動 `vnext/**` 與 `.github/workflows/vnext-ci.yml`）。
2. **Workstation-1 即時狀態重查**：於實際升級切換前再次確認 Workstation-1 本機狀態。
3. **PR #30 審查與授權部署**：由 `DRAFT` 轉為 Ready、審查核准並合併至 `main` 後，依序執行 **Gateway 先行 -> Workstation-1 金絲雀 -> Workstation-2** 單次授權 `workflow_dispatch` 部署。
*(附註：若仍需在操作員安全終端補跑 HTTP CLI `npm run inventory:tasks -- --admin-secret ...` 留存 CLI 輸出，可視作業需求執行；DO 儲存層已直接實證 `0` 活躍任務。)*

---

## 9. 證據交付索引 (Delivered Artifacts on `evidence/issue29-arm64-acceptance`)

- [`ISSUE29_F09A_PREFLIGHT_REPORT.md`](ISSUE29_F09A_PREFLIGHT_REPORT.md)
- [`ISSUE29_F09A_PREFLIGHT_RESULTS.json`](ISSUE29_F09A_PREFLIGHT_RESULTS.json)
- [`evidence/raw-logs/f09a-cloudflare-api-and-do-inventory.log`](evidence/raw-logs/f09a-cloudflare-api-and-do-inventory.log)
- [`evidence/raw-logs/f09a-task-inventory-and-gateway-probes.log`](evidence/raw-logs/f09a-task-inventory-and-gateway-probes.log)
- [`evidence/raw-logs/f09a-github-ci-and-predeploy-audit.log`](evidence/raw-logs/f09a-github-ci-and-predeploy-audit.log)
- [`evidence/raw-logs/f09a-ws2-baseline-and-non-impact.log`](evidence/raw-logs/f09a-ws2-baseline-and-non-impact.log)
