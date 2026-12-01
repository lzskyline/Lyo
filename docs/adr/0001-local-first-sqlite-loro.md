# ADR-0001: Local-first 采用 SQLite + Loro，不采用文件型存储

- **状态**：已采纳
- **决策**：每台设备本地持有完整 SQLite WAL 数据库（`synchronous=FULL`, `foreign_keys=ON`），工作区页面树与各文档正文分别使用 Loro CRDT 存储（快照 + 追加 update 日志）。不采用磁盘 `.md` 文件作为主数据源。
- **理由**：支持飞书级受约束块模型与单元格合并，避免 Markdown 源码双向往返损耗；多端离线编辑与跨设备拖拽页面树天然无冲突收敛；支持单文件一致性备份与 FTS5 毫秒检索。
- **权衡**：通过 Rust 唯一实现的 Markdown 导出器与 Koofr Markdown 增量镜像保证“可迁移、不锁定”。
