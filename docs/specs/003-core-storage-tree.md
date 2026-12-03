# Spec 003: `lyo-core` 本地 SQLite WAL 存储、LoroTree 页面树、版本历史、回收站与滚动快照

- **Feature**: `F-003`
- **Phase**: `P1`
- **状态**: `done`

## 1. 目标
在纯 Rust 核心库 `crates/lyo-core` 中实现完整的 Local-first 存储底座：SQLite WAL + 版本化安全迁移（含冻结样本库升级验证）、基于 `LoroTree` 的无限层级页面树与单一写者文档持久化、历史版本快照与前向恢复、回收站（含“删除后有修改”保护）、确定性投影重建，以及 `VACUUM INTO` + `zstd` 本地滚动快照与校验还原。

## 2. 非目标
- 不在本任务中实现 FTS5 高级检索评分、CAS 附件二进制落盘与 AI 分块实现（留待 `F-004`，但本任务建好对应表结构与最小投影入口）。
- 不在本任务中接入网络同步传输（留待 `F-011`/`F-012`）。
- 严禁依赖 `tauri` 或 `axum`。

## 3. 核心接口契约（`crates/lyo-core`）
- **`VaultStorage`（`src/storage.rs`）**：
  - `open(path: &Path) -> Result<Self>` / `open_in_memory() -> Result<Self>`：
    - 强制执行 `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;`（文件库）与 `PRAGMA quick_check`。
    - 建全 `ARCHITECTURE.md §4.2` 全部表（`meta`, `docs`, `doc_updates`, `outbox`, `sync_cursors`, `page_index`, `revisions`, `links`, `blobs`, `diagram_cache`, `chunks`）。
    - 版本化幂等迁移器：升级已有文件库前先用 `VACUUM INTO` 产出 `pre_migration` 快照，再在事务内迁移并更新 `meta.db_schema_version`。
  - **页面树与文档 CRUD（`src/crdt.rs` + `src/storage.rs`）**：
    - 工作区 `LoroDoc`（`doc_id = "workspace"`）维护 `LoroTree("pages")`，节点 meta 为 `doc_id`、`title`、`icon`、`pinned`、`deleted_at`、`edited_after_delete` 的唯一来源。
    - 方法：`create_page`、`rename_page`、`set_page_icon`、`move_page`、`toggle_pin`、`soft_delete_page`、`restore_page`、`purge_expired_trash(now_ms, retention_days)`、`list_tree()`、`list_trash()`、`list_recent(limit)`。
    - 回收站冲突保护：对已软删除文档合入新的内容更新时，保留新内容并置位 `edited_after_delete = true`。
    - 文档单一写者接口：`load_document_state(doc_id)` 返回快照、版本向量、`schema_version` 与 `read_only`（当 `schema_version > SCHEMA_VERSION` 时 `read_only = true`）；`apply_document_update(doc_id, batch_id, update_bytes, origin)` 在单事务内持久化 `doc_updates`、必要时压缩快照、写入 `outbox` 并增量更新 `page_index`。
    - 每会话随机 `PeerID` 工厂函数，严禁持久化或复用。
  - **版本历史与前向恢复**：
    - `create_revision(doc_id, reason)`：存 Loro `frontiers`、标题及按需快照（`manual` / `auto_hourly` / `auto_daily` / `pre_restore` / `pre_import` / `bulk_delete_guard`）。
    - `prune_revisions(doc_id, now_ms)`：48 小时内按小时、90 天内按天保留自动版本，保留手动与 `pre_*` 锚点。
    - `list_revisions(doc_id)`、`restore_revision(doc_id, rev_id)`：恢复前自动打 `pre_restore` 版本，导出目标版本内容并作为**一次新的前向 Loro update** 写入，保证多端一致。
- **投影重建（`src/projection.rs`）**：
  - `rebuild_projections(&mut self)`：清空并仅从 `docs` + `doc_updates` 重新派生 `page_index`、`links` 等全部投影表，计算并校验内容哈希（SHA-256）与增量投影 100% 一致。
- **本地滚动快照（`src/backup.rs`）**：
  - `create_local_snapshot(&self, snapshots_dir: &Path, now_ms: i64)`：`VACUUM INTO` 临时文件 → `PRAGMA integrity_check` → `zstd` 压缩写入 `.db.zst` + `.sha256` 校验文件 → 按 48 份小时 + 14 份日快照清理过期文件。
  - `restore_local_snapshot(snapshot_path: &Path, target_db: &Path)`：校验 SHA-256 → 解压 → `PRAGMA integrity_check == "ok"`。

## 4. 文件边界
- 改动限于：`Cargo.toml`、`Cargo.lock`、`deny.toml`（若需标准开源许可）、`crates/lyo-core/Cargo.toml`、`crates/lyo-core/src/{lib,storage,crdt,projection,backup}.rs`、`crates/lyo-core/tests/`、`tests/fixtures/db-versions/`。
- 严禁修改 `docs/`、`AGENTS.md`、`packages/`、`apps/`。

## 5. 失败模式与安全边界
- 生产路径严格零 `unwrap`/`expect`/`panic`/`indexing_slicing`/`unsafe`。
- 全部写操作必须在 SQLite 事务内执行，失败原子回滚；日志与 `thiserror` 错误信息严禁包含文档正文或标题原文。
- 损坏快照（篡改 1 字节）必须被 SHA-256 校验拦截并返回结构化错误。

## 6. 性能影响
- 单次增量 `apply_document_update` 只追加小 `doc_updates` 记录，避免每次击键重写全量 snapshot；仅当未压缩更新条数超过阈值（如 32 条）或显式触发时执行快照压缩。

## 7. 验收条款（Acceptance Criteria）
| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-003-01` | 文件库初始化开启 WAL、`synchronous=FULL`、`foreign_keys=ON`、`quick_check`，从冻结 `tests/fixtures/db-versions/v1.sqlite` 升级迁移通过并生成 `pre_migration` 快照，全量写操作事务原子化 | unit |
| `AC-003-02` | `LoroTree` 无限层级页面树支持增/改/移/置顶/最近访问，多端并发移动同一页面合并后无环、无孤儿且结果收敛；高于 `SCHEMA_VERSION` 的文档返回只读标记 | unit |
| `AC-003-03` | 回收站支持软删除、30 天过期清理与还原；页面软删除后收到离线内容更新时保留新内容并标记 `edited_after_delete = true` | unit |
| `AC-003-04` | 版本历史支持自动保留策略（48h 按小时 / 90d 按天）与手动快照；恢复旧版本前自动建 `pre_restore` 快照并以新前向 update 写入，使另一同步副本合并后一致 | unit |
| `AC-003-05` | `rebuild_projections()` 从 `docs` + `doc_updates` 重建后与增量投影内容哈希 100% 一致；本地滚动快照经 `VACUUM INTO` + `integrity_check` + `zstd` + SHA-256 可完整还原且能拦截篡改文件 | unit |
