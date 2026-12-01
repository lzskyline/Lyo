# ADR-0007: PDF 导出采用 Rust 内嵌 Typst

- **状态**：已采纳（待 P0.5 Spike ③ 实测验证中文排版、合并表格与耗时）
- **决策**：在 `crates/lyo-core` 内直接嵌入 `typst`（0.15.x）与 `typst-pdf` 编译 PDF。文档 AST 序列化为 JSON 虚拟文件注入 Typst 模板（不拼接 Typst 标记字符串以杜绝注入），视觉变量由 `packages/design-tokens` 生成。
- **退路**：若 Spike ③ 在中文排版、合并表格或体积上未达标，则退回各平台 WebView 打印方案（接受无书签降级）。
