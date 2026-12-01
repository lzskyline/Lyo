# crates/lyo-core — 领域规范

本 crate 为纯 Rust 核心库，覆盖 storage、crdt、projection、search、export（Markdown/Typst PDF）、blobs、sync 状态机、backup、import。

## 硬约束
1. **零 GUI 与网络运行时耦合**：禁止依赖 `tauri`、`axum` 或硬编码 HTTP/WS 客户端；网络传输通过 `Transport` trait 注入，保证 `crates/lyo-sim` 可确定性仿真。
2. **零 Panic 生产路径**：严格遵守工作区 lint（`unwrap_used` / `expect_used` / `panic` / `indexing_slicing` / `unsafe_code` = deny）；所有错误使用 `thiserror` 结构化定义（仅 FTS5 自定义分词器 FFI 边界可局部 `#[allow(unsafe_code)]` 并附安全不变量说明）。
3. **SQLite 规范**：每次打开连接必须设置 `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;`；多表写入必须在显式事务内完成；迁移前自动创建 `pre_migration` 快照。
4. **投影可重建**：`page_index`、`links`、`chunks`、`doc_fts` 均为衍生投影，必须可通过 `rebuild_projections()` 从 `docs` + `doc_updates` 100% 确定性重建。
5. **版本锁定与单一写者**：`loro` crate 版本必须与 `packages/*/package.json` 中的 `loro-crdt` 完全一致；Rust 侧对已打开文档只做 `import` 与持久化，不并发产生写操作。
6. **日志脱敏**：日志与错误信息禁止输出笔记正文、标题原文、用户 token 或 WebDAV 凭据。
7. **序列化单一来源**：Markdown、Typst 数据 JSON、纯文本、搜索分词预处理与语义分块只在 `lyo-core` 实现，客户端与服务端复用同一套代码。
