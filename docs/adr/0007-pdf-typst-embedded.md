# ADR-0007: PDF 导出采用 Rust 内嵌 Typst

- **状态**：已锁定（P0.5 Spike ③ 验证通过）
- **决策**：在 `crates/lyo-core` 内直接嵌入 `typst 0.15.1`、`typst-pdf 0.15.1` 与 `typst-kit 0.15.1`（系统 CJK 字体 + 嵌入基础字体）离线编译 PDF。文档 AST 序列化为 `data.json` 虚拟文件与 `diagram.svg` 注入静态 Typst 模板（读取 `packages/design-tokens/src/generated/tokens.typ`），严禁拼接 Typst 标记字符串。
- **Spike ③ 实测证据**（`crates/lyo-core/tests/spike_verification.rs`，`AC-002-03`）：
  - 15 KB 中文混排文档（含目录、多级标题书签、`colspan=2`/`rowspan=2` 合并单元格表格、矢量 SVG）编译耗时 **894.5 ms**（预算 ≤ 1500 ms），生成 **175,345 bytes** 合法 PDF（验证 `%PDF-`、`xref`、`/Outlines`、`/Type /Outlines`）；
  - 含 `#panic("inject") = fake #let x = 1 *bold*` 恶意载荷按纯 JSON 字符串渲染，零代码执行；
  - 零 `unwrap`/`expect`/`panic`/`indexing_slicing`。
- **供应链备注**：`typst 0.15.1` 传递锁定 `quick-xml 0.38.x`，`deny.toml` 临时忽略对应两条低危通告（`RUSTSEC-2026-0194`, `RUSTSEC-2026-0195`），待上游 `typst` 升级后移除。
