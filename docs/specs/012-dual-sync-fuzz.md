# Spec 012: 双通道同步引擎（VPS + Koofr 追加日志）、Schema 闸门、大批量删除保护与 `lyo-sim` 多端 Fuzzing

- **Feature**: `F-012`
- **Phase**: `P3`
- **状态**: `ready`

## 1. 目标
严格遵循 `PRD.md` §3.5/§5、`ARCHITECTURE.md` §5、`ADR-0005`、`ADR-0006`、`docs/lyo-engineering-harness.md` §5.2 与 `crates/lyo-core/AGENTS.md`，落地：
1. `crates/lyo-core/src/sync.rs` 中与网络运行时彻底解耦的双通道同步状态机 `SyncEngine` 与 `SyncTransport` / `WebDavClient` trait；
2. Koofr WebDAV 不可变追加日志通道（`.lseg` zstd + SHA-256 尾校验、严格属主目录写入、先 `.tmp-<uuid>` 再 `MOVE` + `HEAD` 大小校验、游标与服务端 `device_id=server` 对等桥接）；
3. Schema 版本闸门与 `unknown_block` 跨版本（N 与 N-1 混跑）字节级零丢失保护；
4. 大批量删除保护（单分钟删除 ≥ 20 篇页面，或单次更新删去单篇 ≥ 50% 且 ≥ 500 字符正文时自动创建 `pre_bulk_delete` 版本快照、记录告警并支持一键撤销恢复）；
5. `crates/lyo-sim` 确定性多设备（3–5 台设备 + 1 VPS + 1 故障注入模拟 Koofr WebDAV）`proptest` 仿真与 Fuzz 套件，覆盖 Harness §5.2 全部 8 条零丢数不变量，并接入 `just test`（PR 级 64 组）与 `just fuzz-sync` / `just nightly`（10,000 组）。

## 2. 非目标
- 不在本任务中实现宿主机定时 restic/rclone 恢复演练（`just verify-recovery`）、桌面端 Tauri 同步设置面板与健康页 UI（留待 `F-013`）。
- 不在本任务中修改 `packages/doc-schema/schema.json` 或 `packages/design-tokens/tokens.json`。
- `crates/lyo-core` 严禁引入 `tauri`、`axum` 或硬编码异步 HTTP/WebSocket 运行时依赖（所有网络交互必须通过 trait 注入）。

## 3. 接口与产品契约

### 3.1 协议与核心同步状态机（`crates/lyo-sync-proto` + `crates/lyo-core/src/sync.rs`）
1. **向后兼容协议扩展（`crates/lyo-sync-proto`）**：
   - `SyncEntry` 增补可选字段 `#[serde(default = "default_schema_version")] pub schema_version: u32`（默认 `1`，完全兼容既有 JSON 载荷），用于在同步批次中声明目标文档的 schema 版本。
2. **传输层解耦抽象（`crates/lyo-core/src/sync.rs`）**：
   - `crates/lyo-core` 依赖纯数据 crate `lyo-sync-proto`，严禁引入网络运行时。
   - 定义 `SyncChannel { Vps, Koofr }`（SQLite 标识 `"vps"` / `"koofr"`）、`ChannelHealth { healthy: bool, read_only: bool, min_client_version: Option<String>, detail: String }`、`PulledBatch { peer: String, cursor: String, batch: SyncBatch }`、`PullBatchesOutput { batches: Vec<PulledBatch>, next_cursors: BTreeMap<String, String>, read_only: bool, min_client_version: Option<String> }`。
   - 定义同步 trait `SyncTransport`：
     - `fn channel(&self) -> SyncChannel;`
     - `fn health(&mut self) -> Result<ChannelHealth>;`
     - `fn put_blob(&mut self, sha256: &str, bytes: &[u8]) -> Result<()>;`
     - `fn get_blob(&mut self, sha256: &str) -> Result<Vec<u8>>;`
     - `fn push_batch(&mut self, batch: &SyncBatch) -> Result<String>;`（返回确认引用，如 VPS `seq` 或 Koofr 段路径）
     - `fn pull_batches(&mut self, cursors: &BTreeMap<String, String>) -> Result<PullBatchesOutput>;`
3. **Outbox、Blob 先行与幂等拉取（`SyncEngine`）**：
   - **禁止回声放大**：仅本地产生的写入（`origin` 属于 `"local" | "import" | "restore"`）进入 `outbox`（`'vps'` 与 `'koofr'` 双通道）；远端导入的更新（`origin` 属于 `"vps" | "koofr"`）**严禁**再写回 `outbox`。
   - **Blob 先行**：推送每个未确认 `outbox` 批次前，先提取该批次涉及的本地未上传 CAS blob（`blobs` 表中 `present=1` 且对应通道 `uploaded_* = 0`），按 `put_blob` 上传并标记 `mark_blob_uploaded(sha256, channel)` 后，再推送 `SyncBatch`；推送成功后在事务内写 `outbox.acked_at` 与 `outbox.ack_ref`。
   - **事务化拉取与幂等**：拉取远端批次时，先为缺失的 `blob_refs` 调用 `get_blob` 并做 SHA-256 完整性校验后写入本地 CAS（不匹配直接报错拒绝，不推进游标）；随后在同一 SQLite 事务内按 `batch_id` 幂等合并每个 `SyncEntry`（若目标 page 尚不存在于 `docs` 表，则自动以远端 `schema_version` 建立 `docs` 行；若为 `workspace` 更新则自动执行无环/无孤儿树修复与 `page_index` 重建），仅在事务提交后推进 `sync_cursors(channel, peer, cursor)`。
   - **双通道编排（`SyncEngine::sync_once`）**：
     - 接收 `storage: &VaultStorage`、`blobs_root: &Path`、可选 `vps: Option<&mut V>`、可选 `koofr: Option<&mut K>` 与 `now_ms: i64`；
     - 支持独立配置 `max_supported_schema_version: u32`（默认 `crate::schema_gen::SCHEMA_VERSION`），便于 `lyo-sim` 同进程模拟 `N` 与 `N-1` 客户端混跑；
     - 当 VPS 不可达或返回错误时，记录 `vps_healthy = false` 并自动降级至 Koofr 追加日志通道完成推拉，不阻断也不丢数；VPS 恢复后，尚未在 `vps` 通道确认的 `outbox` 自动补推，重复到达的批次按 `batch_id` 幂等跳过；
     - 同步后更新 `meta` 中的通道健康状态（`vps_healthy`、`koofr_healthy`、`last_sync_at`、`sync_read_only`），`VaultStorage::vault_status()` 读取真实健康状态而非写死常量。

### 3.2 Koofr 追加日志传输层（`KoofrWebDavTransport` + `WebDavClient`）
1. **纯抽象 `WebDavClient` trait**：
   - `list_dir(&mut self, dir: &str) -> Result<Vec<String>>`（返回子项名称，区分目录与文件）；
   - `get_bytes(&mut self, path: &str) -> Result<Vec<u8>>`；
   - `put_bytes(&mut self, path: &str, bytes: &[u8]) -> Result<()>`；
   - `move_path(&mut self, from: &str, to: &str) -> Result<()>`；
   - `head_size(&mut self, path: &str) -> Result<u64>`；
   - `mkcol_all(&mut self, dir: &str) -> Result<()>`。
2. **固定目录布局（严格对齐 `ARCHITECTURE.md` §5.3）**：
   - `/lyo/sync/v1/<workspace_id>/devices/<device_id>/segments/<seq:012>-<batch_id>.lseg`
   - `/lyo/sync/v1/<workspace_id>/devices/<device_id>/checkpoints/<ts>-<docset_hash>.lckp`
   - `/lyo/sync/v1/<workspace_id>/devices/<device_id>/cursors.json`
   - `/lyo/sync/v1/<workspace_id>/blobs/<sha256[0..2]>/<sha256>`
3. **`.lseg` 自校验不可变段格式**：
   - 格式：`b"LSEG"`（4 字节魔数）+ `1u8`（格式版本）+ `zstd(serde_json(SyncBatch))` + `sha256(magic || version || zstd_payload)`（32 字节尾校验）。
   - 解码必须先校验魔数、版本与 32 字节 SHA-256 尾校验，截断或篡改文件返回 `CoreError::ChecksumMismatch` / `CoreError::Integrity`，严禁部分应用或跳过游标。
4. **属主隔离与原子发布**：
   - 任何写入（`.lseg`、`cursors.json`、`.lckp`、`blobs/`）必须先 `put_bytes` 到同目录 `.tmp-<nonce>` → `head_size` 校验 → `move_path` 到最终不可变路径 → `head_size` 二次校验；
   - 设备 `<device_id>` **严禁**写入、修改或删除其他设备目录下的任何文件；拉取时忽略 `.tmp-*` 临时文件，按 `<seq:012>` 数值升序仅读取严格大于当前 `sync_cursors('koofr', peer)` 的段文件。
5. **服务端对等桥接（`device_id = "server"`）**：
   - 提供服务端与 Koofr 的对等桥接能力（`crates/lyo-sync-server` 或 `lyo-core::sync` 复用），将 VPS 累积批次以 `device_id = "server"` 写入自身 Koofr 段目录，并可从其他设备的 Koofr 段目录拉取追平进 VPS `updates` 日志。

### 3.3 Schema 版本闸门与 `unknown_block` 保留（`ADR-0006`）
- 当客户端（`max_supported_schema_version = N - 1`）通过同步收到 `schema_version = N` 的远端文档更新（含未知块类型，如 `future_widget` / `unknown_block` 及其原始 JSON/字节载荷）：
  - **允许且完整落盘远端 CRDT 更新**（不丢弃任何字节），并将本地 `docs.schema_version` 提升至 `max(local, incoming)`；
  - `load_document_state_with_max_schema(doc_id, max_schema)` 返回 `read_only = true`；
  - 任何**本地**写操作（`origin` 为 `"local" | "import" | "restore"`，以及 `restore_revision`）尝试修改该文档时，一律拒绝返回错误；
  - 若将该文档或其历史同步回 `schema_version = N` 的客户端，未知块原始载荷 100% 字节一致保留。

### 3.4 大批量删除保护（`PRD.md` §3.5 / §5）
- 定义配置 `BulkDeletePolicy`（默认值对齐 PRD）：
  - `max_pages_per_minute: usize = 20`（任意 60,000 ms 窗口内被软删除页面达到 ≥ 20 篇）；
  - `min_doc_delete_ratio_percent: u8 = 50` 且 `min_doc_delete_chars: usize = 500`（单次文档更新删除正文字符数 ≥ 500 且占更新前字符数 ≥ 50%）。
- 无论触发来源是本地操作还是远端同步批次：
  - **在破坏性状态落盘之前**，自动为受影响文档/工作区创建 `reason = "pre_bulk_delete"` 的版本快照（因前缀 `pre_` 永久免疫自动清理）；
  - 在 SQLite `bulk_delete_alerts` 表（通过平滑迁移新增，保持 `v1.sqlite` 升级测试与 `pre_migration` 快照完整通过）持久化结构化 `BulkDeleteAlert`（含 `alert_id`、`kind`、`affected_doc_ids`、`revision_ids`、`deleted_pages`、`chars_removed`、`created_at`、`dismissed`）；
  - 提供 `list_bulk_delete_alerts(&self)`、`undo_bulk_delete_alert(&self, alert_id: &str)`（一键恢复全部被删页面或按 `pre_bulk_delete` 前向恢复文档内容，并标记告警已处理）与 `dismiss_bulk_delete_alert(&self, alert_id: &str)`。

### 3.5 `crates/lyo-sim` 确定性多端仿真与 Proptest Fuzzing（Harness §5.2）
- 拓扑：3–5 台真实 `VaultStorage` + `SyncEngine` 设备（含 `schema_version = N` 与 `N - 1` 混跑）、1 台真实 `lyo-sync-server::SyncServer` 实例、1 台可故障注入的 `MockKoofrWebDav`（内建属主强制断言：任何跨设备目录修改/删除立即触发失败）。
- 操作集合：并发文本与富文本块编辑、合并/拆分表格与行列增删（附 Rust 表格 `TableMap` 校验与规范化器，断言规范化 ≤ 2 轮稳定）、跨设备并发移动同一页面（含潜在成环移动）、软删除/恢复与删除后另一端并发编辑（`edited_after_delete`）、大批量删除与一键撤销、CAS 附件引用同步、`schema N` 写入 `unknown_block` 与 `schema N-1` 只读同步。
- 故障注入：网络分区（单设备/多设备隔离后恢复）、消息乱序、重复投递（含 **10× 重复投递幂等断言**）、截断/损坏 `.lseg` 与 HTTP 503/半截上传/PROPFIND 列表延迟、崩溃点注入（`.tmp` 写入后未 `MOVE` 即崩溃、应用后未推进游标即重启）、VPS 整体宕机后仅经 Koofr 恢复并稍后重连 VPS、设备时钟偏移（`-3600s`..`+3600s`）。
- **每轮必须全部断言的 8 条不变量**：
  1. 网络恢复并完成收敛后，全部节点文档 JSON/AST 与页面树严格相等；
  2. 页面树无环、无孤儿；
  3. 依据“操作意图账本”，所有未被显式删除的字符与页面一个不丢；
  4. `unknown_block` 原始字节在 `schema N` 与 `N - 1` 节点间原样保留；
  5. 所有表格 `TableMap` 合法（矩形网格、无重叠/越界跨度），规范化在 ≤ 2 轮内达到不动点；
  6. 任意批次重复投递 10 次后，文档快照、页面树与投影哈希零变化；
  7. 每个节点的 SQLite 均通过 `PRAGMA integrity_check == "ok"`，且 `rebuild_projections()` 结果与增量投影完全一致；
  8. Koofr 通道上零文件被属主以外设备修改或删除。
- **执行与规模**：
  - `just test` 默认运行 PR 级 `64` 组（耗时控制在预算内，总 `just test` ≤ 90 s）；
  - `justfile` 新增 `fuzz-sync N="64"` 配方，并将 `nightly` 接入 `just fuzz-sync 10000`；任何失败种子由 `proptest` 写入 `proptest-regressions/`。

## 4. 文件边界
- 允许改动：`Cargo.toml`、`Cargo.lock`、`justfile`、`crates/lyo-sync-proto/`、`crates/lyo-core/`、`crates/lyo-sync-server/`（仅新增最小 Koofr `device_id=server` 桥接与公共辅助）、`crates/lyo-sim/`。
- 严禁改动：`docs/prd/`、`docs/adr/`、`docs/roadmap/features.json`（由主控验收更新）、`packages/doc-schema/schema.json`、`packages/design-tokens/tokens.json`、`apps/lyo-app/`。
- 新增 Rust 依赖（如 `proptest`）必须全部通过 `cargo deny check`。

## 5. 失败模式与安全边界
- **零 Panic**：`lyo-core`、`lyo-sync-proto`、`lyo-sync-server`、`lyo-sim` 生产路径严禁 `unwrap`/`expect`/`panic`/`indexing_slicing`/`unsafe`。
- **零丢数**：半截 `.lseg`、SHA-256 不匹配、blob 缺失或事务失败时不得推进 `sync_cursors`，确保后续重试自动自愈。
- **零越权写**：Koofr 通道严格校验 `device_id`、`workspace_id`、`batch_id`、`sha256` 字符集，杜绝路径穿越与跨设备覆盖。
- **日志脱敏**：错误信息禁止包含笔记正文、标题原文、token 或 WebDAV 凭据。

## 6. 性能影响
- 64 组 PR 级多端 Fuzz 须控制在 ≤ 30 s 内完成，保证全量 `just test` ≤ 90 s；10,000 组仅在 `just fuzz-sync 10000` / `just nightly` 执行。

## 7. 验收条款（Acceptance Criteria）
| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-012-01` | `SyncEngine` 与 `SyncTransport` 完整解耦，实现 blob 先行上传、本地写入不回声放大、双通道（VPS + Koofr）同步与 VPS 宕机后自动降级至 Koofr 并待 VPS 恢复后自动补齐收敛；`VaultStatus` 反映真实通道健康态 | unit / integration |
| `AC-012-02` | `KoofrWebDavTransport` 严格遵循 `/lyo/sync/v1/<workspace_id>/devices/<device_id>/segments/<seq:012>-<batch_id>.lseg` 布局、`.lseg` zstd+SHA-256 尾校验、先 `.tmp` 再 `MOVE` + `HEAD` 大小校验、属主隔离不变量与服务端 `device_id=server` 对等桥接；损坏/半截段文件被拒绝且不推进游标 | unit / integration |
| `AC-012-03` | Schema 版本闸门与 `unknown_block` 保护实测通过：`schema N-1` 客户端可完整拉取并持久化 `schema N` 文档（含 `unknown_block` 原始字节），本地进入只读拒绝写入，且再同步回 `schema N` 客户端时 `unknown_block` 100% 字节无损 | unit / integration |
| `AC-012-04` | 大批量删除保护双阈值（60s 内软删 ≥ 20 篇页面；单次更新删去单篇 ≥ 50% 且 ≥ 500 字符）在本地与远端同步路径均自动触发 `pre_bulk_delete` 不可清理快照与持久化告警，且 `undo_bulk_delete_alert` 可一键无损恢复 | unit / integration |
| `AC-012-05` | `crates/lyo-sim` 3–5 设备 + VPS + 故障注入 Koofr 确定性 `proptest` Fuzzing 在 64 组 PR 级（`just test`）与 `just fuzz-sync` 均 100% 通过 Harness §5.2 全部 8 条不变量（收敛、无环无孤儿、零丢数账本、`unknown_block`、表格 TableMap ≤ 2 轮稳定、10× 重放幂等、SQLite `integrity_check` + 投影重建等价、Koofr 零越权写删） | fuzz |
