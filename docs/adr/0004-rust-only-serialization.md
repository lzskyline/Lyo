# ADR-0004: 序列化只在 Rust 实现

- **状态**：已采纳（`F-009` 已落地并验证）
- **决策**：文档的 Markdown 导出/导入、Typst PDF 数据 JSON 生成、纯文本提取、搜索索引输入以及 AI 语义分块，全部只在 `crates/lyo-core` 实现。客户端导出和 VPS `lyo-sync-server` Markdown 镜像共用同一 crate。
- **锁定纯 Rust 依赖（全部通过 `cargo-deny` MIT/Apache 审计）**：
  - `pulldown-cmark = "=0.13.6"`（GFM/表格/任务列表/删除线/数学公式/Wikilinks 解析）
  - `zip = "=9.1.3"`（仅启用 `deflate`，防 ZIP Slip/符号链接/大小超限）
  - `roxmltree = "=0.21.2"`（HTML 合并表格与 SVG 校验）
  - `image = "=0.25.10"`（仅启用 `png`/`jpeg`/`gif`/`webp` 格式探测与 PDF 嵌入预校验）
  - `percent-encoding = "=2.3.2"`（Markdown 路径编码与防编码穿越解码）
- **理由**：避免前后端维护两套序列化逻辑造成格式漂移；服务端生成 Koofr Markdown 镜像无需依赖 Node/浏览器运行时。
