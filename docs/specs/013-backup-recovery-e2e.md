# Spec 013: 容灾备份闭环（`restic`/`rclone` 镜像、心跳告警、`verify-recovery` 演练、客户端同步与健康页、macOS 打包验收）

- **Feature**: `F-013`
- **Phase**: `P3`
- **状态**: `ready`

## 1. 目标
严格遵循 `PRD.md` §0/§5/§6、`ARCHITECTURE.md` §5/§6、`ADR-0005`、`ADR-0010`、`ADR-0012`、`docs/playbooks/disaster-recovery.md`、`docs/playbooks/release.md` 与 `docs/lyo-engineering-harness.md` §5.5/§7/§10，完成 P3 收官闭环：
1. 完善 `lyo-sync-server` 纯 CLI 备份与校验命令（`snapshot`、`health --verify-blobs`）以及 `deploy/scripts/` 下的 `restic` + `rclone --backup-dir` 备份、每周恢复演练与脱敏心跳告警脚本；
2. 落地全自动端到端灾难恢复演练 `just verify-recovery`（本地真实 `rclone serve webdav` + `restic` + `rclone sync` + `lyo-sync-server` + `sqlite3` 校验，严格按 `disaster-recovery.md` 执行清库恢复并断言数据 100% 一致）；
3. 在 `apps/lyo-app/src-tauri` 落地客户端真实 HTTP VPS 传输层与完整 WebDAV（含 `PROPFIND`）Koofr 追加日志传输层，新增零漂移 `tauri-specta` 同步配置/配对/触发/大批量删除告警撤销 IPC，并在 `packages/ui` 完整呈现同步设置、通道健康与大批量删除一键撤销横幅；
4. 落地 `just release mac` 自签 macOS 应用包（`Lyo.app` ad-hoc `codesign` + `lyo-sync-server` release 二进制 + `updates-latest.json` 校验清单）以及 `tests/smoke/release-mac.md` 与 `docs/release/CHANGELOG.md`。

## 2. 非目标
- **严禁为服务端增加任何 Web 管理后台或登录页面**（保持纯 CLI 运维）。
- 不在本任务中实现 Windows（`F-014`）或 Android（`F-015`）打包发布。
- 不在本任务中进行全局视觉样式重构（留待 P3 闭环后统一执行现代化飞书级 UI 设计迭代；本任务所有 UI 样式仍必须 100% 遵循 `var(--lyo-*)` Token 规范）。
- 严禁在 `crates/lyo-core` 引入 `tauri`、`axum` 或 HTTP 运行时依赖；客户端 HTTP/WebDAV 实现严格放在 `apps/lyo-app/src-tauri/src/`，服务端 CLI 扩展严格放在 `crates/lyo-sync-server/`。

## 3. 接口与产品契约

### 3.1 服务端备份/校验 CLI 与心跳告警脚本（`crates/lyo-sync-server` + `deploy/`）
1. **CLI 扩展（`crates/lyo-sync-server/src/lib.rs`）**：
   - `lyo-sync-server health [--verify-blobs]`：
     - 不带 `--verify-blobs` 时保持既有轻量检查；
     - 带 `--verify-blobs` 时遍历 `blobs` 表中全部记录，校验磁盘 CAS 文件存在、大小一致且真实 SHA-256 与主键一致；任一缺失或篡改时 `HealthStatus.ok = false`、`db_integrity` 或日志给出脱敏错误摘要（不打印正文或凭据）并以非 0 退出码退出。
   - `lyo-sync-server snapshot --output <PATH>`：
     - 在 WAL 连接上执行 `VACUUM INTO '<tmp>'` → 打开临时库执行 `PRAGMA integrity_check`（必须等于 `"ok"`）→ 原子 `rename` 至 `<PATH>`，供 `restic` 零锁冲突备份。
2. **宿主机备份与每周演练脚本（`deploy/scripts/`）**：
   - `deploy/scripts/backup.sh`：
     - 读取环境变量（`LYO_SERVER_BIN`、`LYO_SERVER_DATA_DIR`、`RESTIC_REPOSITORY`、`RESTIC_PASSWORD`、`LYO_RCLONE_MIRROR_REMOTE`、`LYO_RCLONE_BACKUP_DIR`、`LYO_HEARTBEAT_WEBHOOK_URL`（可选）、`LYO_BACKUP_REPORT_PATH`（可选））；
     - 顺序执行：`lyo-sync-server snapshot` → `restic backup`（快照 DB 与 `blobs/`）→ `restic forget --prune --keep-hourly 48 --keep-daily 30 --keep-weekly 12 --keep-monthly 24` → `lyo-sync-server backup-mirror` → `rclone sync --backup-dir`；
     - 写入结构化 JSON 备份报告（`status`、`started_at`、`finished_at`、`snapshot_id`、`error` 脱敏字段），且若配置 `LYO_HEARTBEAT_WEBHOOK_URL` 则通过 `curl` 上报成功/失败心跳（绝不附带任何凭据、密码或文档内容）。
   - `deploy/scripts/weekly-drill.sh`：执行 `restic check` + 临时目录 `restic restore latest` + `sqlite3 ... "PRAGMA integrity_check;"` + `lyo-sync-server health --verify-blobs` 并输出健康报告与可选心跳。
   - 更新 `deploy/README.md` 补充备份、演练与 cron/systemd 配置说明。

### 3.2 自动化灾难恢复演练 `just verify-recovery`（`scripts/verify-recovery.mjs` + `justfile`）
- `justfile` 新增 `verify-recovery:`（运行 `node scripts/verify-recovery.mjs`），并接入 `nightly:`。
- `scripts/verify-recovery.mjs` 完整自动化执行以下真实闭环（严禁 Mock 替代 `rclone`/`restic`/`lyo-sync-server`）：
  1. 在临时目录创建独立工作区，分配随机可用本地端口并启动真实 `rclone serve webdav`（带临时 Basic 认证，不污染宿主机 `~/.config/rclone`）；
  2. 使用已构建的 `lyo-sync-server` 二进制（未构建时先编译）初始化服务端数据目录，写入包含嵌套页面树、中文富文本与 CAS 附件的真实 Loro 同步批次，计算灾前页面数、每页正文 SHA-256 哈希与 blob SHA-256 清单；
  3. 调用 `deploy/scripts/backup.sh`（或等价真实命令链路：`lyo-sync-server snapshot` → `restic init` + `restic backup` 至 `rclone` WebDAV 仓库 → `lyo-sync-server backup-mirror` → `rclone sync --backup-dir` 至 WebDAV 镜像目录）；
  4. 彻底删除原始服务端数据目录与本地镜像目录（模拟 VPS 故障清空）；
  5. 严格按 `docs/playbooks/disaster-recovery.md` 步骤执行恢复：`restic snapshots` → `restic restore latest` → `sqlite3 ... "PRAGMA integrity_check;"` → 重建数据目录 → `lyo-sync-server health --verify-blobs` → `lyo-sync-server backup-mirror`；
  6. 逐项断言：SQLite `integrity_check == "ok"`、`health --verify-blobs` `ok == true`、恢复后的页面数与内容哈希与灾前 100% 匹配、全部 CAS blob 字节与 SHA-256 完好、WebDAV 远端 Markdown 镜像文件可读且包含预期页面文本；
  7. 通过 `finally` 稳定关闭 `rclone serve` 子进程并清理全部临时目录。

### 3.3 客户端双通道真实传输、零漂移 IPC 与同步/健康 UI（`apps/lyo-app/src-tauri` + `packages/bindings` + `packages/host-bridge` + `packages/ui`）
1. **客户端传输层（`apps/lyo-app/src-tauri/src/`）**：
   - 引入 `lyo-sync-proto = { path = "../../../crates/lyo-sync-proto" }`（仅在 `apps/lyo-app/src-tauri/Cargo.toml`）。
   - 新增 `apps/lyo-app/src-tauri/src/sync_client.rs`：
     - `HttpVpsTransport` 实现 `lyo_core::sync::SyncTransport`：通过 `reqwest::blocking::Client` 对接 `GET /v1/health`、`PUT/GET /v1/blobs/:sha256`、`POST /v1/sync/push`、`GET /v1/sync/pull`（附 `Authorization: Bearer <token>` 与 `X-Lyo-Client-Version: 0.1.0`），正确识别 `426 Upgrade Required` 并映射为 `read_only = true`；
     - `pair_with_vps(vps_url, pairing_code, device_name, client_version)` 调用 `POST /v1/pair` 并返回 `PairResponse`；
     - 校验 URL 格式（仅允许 `http://127.0.0.1` / `http://localhost` 用于本地测试，或 `https://` 用于生产），错误信息严禁包含 token 或密码。
   - 扩展 `apps/lyo-app/src-tauri/src/webdav.rs`：
     - 实现完整 `lyo_core::sync::WebDavClient`（`list_dir` 走 `PROPFIND Depth: 1` 并用 `roxmltree` 或严谨 XML 解析 `<href>` 剥离目录前缀返回直属子项名、`get_bytes`、`put_bytes`、`move_path`（仅对非 `cursors.json` 设 `Overwrite: F`）、`head_size`、`mkcol_all`），支持自定义 `base_url`（默认 `https://app.koofr.net/dav/Koofr`）供真实 Koofr 与本地 Mock WebDAV 测试共用。
   - 本地同步配置文件 `<data_dir>/sync-config.json`（Unix 权限 `0600`）：持久化 VPS（`url`、`workspace_id`、`device_id`、`token`）与 Koofr（`webdav_url`、`workspace_id`、`username`、`password`）；对外视图 `SyncConfigView` 严格脱敏（**绝不向 WebView 返回明文 `token` 或 `password`**）。
2. **新增 `tauri-specta` 强类型 IPC 命令（零漂移生成至 `packages/bindings` & `packages/host-bridge`）**：
   - `get_sync_config() -> SyncConfigView`（`vps_url: Option<String>`, `workspace_id: Option<String>`, `paired_device_id: Option<String>`, `vps_paired: bool`, `koofr_configured: bool`, `koofr_username: Option<String>`, `koofr_webdav_url: Option<String>`）
   - `pair_vps(vps_url: String, pairing_code: String, device_name: String) -> SyncConfigView`
   - `save_koofr_sync_config(username: String, password: String, workspace_id: String, webdav_url: Option<String>) -> SyncConfigView`
   - `trigger_sync() -> SyncRunSummary`（`vps_healthy: bool`, `koofr_healthy: bool`, `pushed: u32`, `pulled: u32`, `read_only: bool`, `detail: String`）
   - `list_bulk_delete_alerts() -> Vec<BulkDeleteAlertView>`（`alert_id`, `kind`, `affected_doc_ids`, `deleted_pages: u32`, `chars_removed: u32`, `created_at: i64`, `dismissed: bool`）
   - `undo_bulk_delete_alert(alert_id: String) -> ()`
   - `dismiss_bulk_delete_alert(alert_id: String) -> ()`
   - `InMemoryHostBridge` 与 `TauriHostBridge` 均完整实现上述 7 条命令，并运行 `just gen-bindings` 确保 `check-bindings` 零漂移。
3. **桌面 UI 同步设置、健康页与大批量删除撤销横幅（`packages/ui`）**：
   - 在顶部工作区（若有未忽略的 `BulkDeleteAlert`）显示安全保护横幅，清晰展示受影响页数/字数，并提供「一键撤销恢复」与「忽略」按钮；
   - 在「同步与备份」面板中完善：
     - VPS CLI 配对区（VPS 地址输入框 placeholder 使用白名单 `https://sync.lyo.local`、CLI 配对码输入框、设备名输入框与「配对 VPS」按钮）；
     - Koofr 追加日志同步配置区（Koofr 用户名、应用密码、工作区 ID 与保存按钮）；
     - 「立即双向同步」操作按钮与结果提示，实时展示 VPS 通道健康态、Koofr 通道健康态、只读版本闸门提醒、待同步数量、最后同步/本地快照/Koofr 备份时间与当前设备 ID；
   - 所有新增 CSS 100% 使用 `var(--lyo-*)` Token（通过 `check-tokens` 与 `check-offline`）。

### 3.4 macOS 自签打包配方与发版清单（`justfile` + `scripts/release-mac.mjs` + `tests/smoke/release-mac.md` + `docs/release/CHANGELOG.md`）
- 新增 `scripts/release-mac.mjs` 并在 `justfile` 添加 `release target="mac":` 配方：
  - `target == "mac"` 时：执行 `pnpm --filter @lyo/app build`、`cargo build --release -p lyo-app`、`cargo build --release -p lyo-sync-server`；
  - 组装标准 macOS 应用包 `dist/mac/Lyo.app`（`Contents/Info.plist`、`Contents/MacOS/lyo-app`、`Contents/Resources/icon.png`），执行原生 `codesign --force --deep --sign -` ad-hoc 签名并校验 `codesign --verify`；
  - 独立服务端二进制输出到 `dist/server/lyo-sync-server`，同时在 `Lyo.app/Contents/Resources/` 中保留一份。
  - 生成 `dist/mac/updates-latest.json`（含 `version`、`sha256`、`published_at` 与白名单占位发布路径，绝不引入非白名单外链 URL）。
- 补齐 `tests/smoke/release-mac.md`（覆盖安装/升级、数据完整、断网启动、同步、PDF/MD 导出、中文 IME、大文档滚动勾选清单）与 `docs/release/CHANGELOG.md`（写明 `schema_version = 1`、`protocol_version = 1`、`min_client_version = 0.1.0`）。

## 4. 文件边界
- 允许改动：`justfile`、`Cargo.lock`、`crates/lyo-sync-server/`、`deploy/`、`scripts/verify-recovery.mjs`、`scripts/release-mac.mjs`、`apps/lyo-app/src-tauri/`、`packages/bindings/`、`packages/host-bridge/`、`packages/ui/`、`tests/`、`docs/release/CHANGELOG.md`。
- 严禁改动：`docs/prd/`、`docs/adr/`、`docs/roadmap/features.json`（由主控验收更新）、`packages/doc-schema/schema.json`、`packages/design-tokens/tokens.json`、`crates/lyo-core/`（除极必要公开导出外严禁引入任何网络/GUI 依赖）。
- 所有 `.ts`/`.tsx`/`.js`/`.jsx`/`.json`/`.html`/`.css` 文件中严禁出现白名单外的 `https?://` URL（参考 `scripts/harness/check-offline.mjs`：白名单仅含 `https://sync.lyo.local`、`https://koofr.eu`、`https://schema.tauri.app`、`https://biomejs.dev`）。

## 5. 失败模式与安全边界
- **零明文泄漏**：`get_sync_config`、日志与心跳回调严禁暴露 Bearer token、配对码、WebDAV 密码、restic 密码或笔记正文；`sync-config.json` 必须设为仅当前用户可读（`0600`）。
- **零僵尸进程**：`scripts/verify-recovery.mjs` 必须在 `finally` 中回收 `rclone serve` 进程并清理临时目录。
- **零 Panic 与零漂移**：生产 Rust 代码严禁 `unwrap`/`expect`/`panic`/`indexing_slicing`/`unsafe`；所有新 IPC 命令必须重新生成绑定并通过 `check-bindings`。

## 6. 性能影响
- `just verify-recovery` 作为独立命令与 `nightly` 项运行（单次演练目标 ≤ 30 s），不拖慢日常 `just check`（≤ 15 s）与 `just test`（≤ 90 s）。

## 7. 验收条款（Acceptance Criteria）
| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-013-01` | `lyo-sync-server snapshot`（`VACUUM INTO` + `integrity_check`）与 `health --verify-blobs`（正常通过、篡改/缺失 blob 报错非零退出）实测通过；`deploy/scripts/backup.sh` 与 `weekly-drill.sh` 完整落地并实测脱敏心跳回调（成功/失败）且零 Web 管理台 | integration |
| `AC-013-02` | `just verify-recovery` 端到端真实演练通过：本地 `rclone serve webdav` + `restic` 加密备份 + `rclone sync --backup-dir` Markdown 镜像 → 彻底清库 → 按 `disaster-recovery.md` 恢复，断言 SQLite `integrity_check`、`health --verify-blobs`、页面数/内容哈希、CAS blob 完整性与镜像可读性 100% 一致 | e2e / integration |
| `AC-013-03` | 客户端 `HttpVpsTransport` + 完整 `HttpWebDavClient`（含 `PROPFIND`）与 7 条零漂移 `tauri-specta` 同步/告警 IPC 实测通过（对接真实 `lyo-sync-server` 与本地 WebDAV 完成配对与双向同步，凭据不回传前端）；桌面 UI 支持 VPS CLI 配对、Koofr 同步配置、手动同步、通道健康态与大批量删除一键撤销横幅且 100% 通过 `check-tokens` / `check-offline` | integration / unit |
| `AC-013-04` | `just release mac` 配方、ad-hoc `codesign` 签名与校验清单生成脚本完备，`tests/smoke/release-mac.md` 与 `docs/release/CHANGELOG.md` 齐备；全量 `just verify`、`just verify-recovery`、`cargo deny check` 与 `cargo build -p lyo-app` / `lyo-sync-server` 通过 | integration / smoke |
