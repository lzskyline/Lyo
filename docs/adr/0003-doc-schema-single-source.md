# ADR-0003: doc-schema 单一来源与代码生成

- **状态**：已采纳
- **决策**：`packages/doc-schema/schema.json` 是文档节点、属性、语义色枚举、标记与版本号的唯一来源。代码生成器自动生成 TypeScript（ProseMirror Schema 配置与类型）和 Rust（AST / 校验枚举）产物，由 `check-doc-schema` 在 `just check` 中校验零漂移。
- **演进规则**：只做加法演进，禁止原地改名或删除既有节点与必填字段；未知节点必须保留为 `unknown_block`。
- **理由**：防止前端编辑器与 Rust 序列化/导出/投影之间出现字段漂移。
