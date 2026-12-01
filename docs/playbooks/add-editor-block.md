# Playbook: 新增编辑器块类型

1. 在 `packages/doc-schema/schema.json` 以加法方式添加节点定义（不改旧字段语义）。
2. 运行 schema 代码生成（`just gen-schema`），确认 TS 与 Rust 生成产物无手工修改。
3. 在 `packages/editor` 补充 ProseMirror/Tiptap 扩展、Markdown InputRule 与斜杠菜单条目（含中文与拼音首字母）。
4. 实现受 Token 约束的 React NodeView（样式只用 `var(--lyo-*)`）。
5. 在 `crates/lyo-core` 补充 Markdown、Typst 数据 JSON、纯文本与分块序列化实现。
6. 在 `ClipboardNormalizer` 增加粘贴映射，并在视觉样板页增加该块示例。
7. 补充带 AC 编号的单元测试、按键矩阵条目与 E2E 测试，跑通 `just verify`。
