# ADR-0004: 序列化只在 Rust 实现

- **状态**：已采纳
- **决策**：文档的 Markdown 导出、Typst PDF 数据 JSON 生成、纯文本提取、搜索索引输入以及 AI 语义分块，全部只在 `crates/lyo-core` 实现。客户端导出和 VPS `lyo-sync-server` Markdown 镜像共用同一 crate。
- **理由**：避免前后端维护两套序列化逻辑造成格式漂移；服务端生成 Koofr Markdown 镜像无需依赖 Node/浏览器运行时。
