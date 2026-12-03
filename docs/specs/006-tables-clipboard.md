# Spec 006: 轻量富表格（合并/拆分单元格）与 Excel/WPS/飞书/网页粘贴保真清洗器

- **Feature**: `F-006`
- **Phase**: `P1`
- **状态**: `done`

## 1. 目标
在 `packages/editor` 落地飞书风格的轻量富表格编辑能力（合并/拆分单元格、表头行/列切换、行列增删、单元格 7 档语义底色、合法 `TableMap` 规范化）与纯函数 `ClipboardNormalizer`（支持 Excel Windows `<style>` 类展开、Excel Mac、WPS、飞书表格/文档、wolai、Chrome、微信公众号及 TSV 回退，保留 `rowspan`/`colspan` 与 CIELAB ΔE 语义色吸附，剥离一切非法字体/字号/行高/MSO 脏样式），并挂载到 `<LyoEditor>` 的 `handlePaste` 管线；同时将 `just check` 的 `tsc --noEmit` 扩展覆盖全量 `packages/*`。

## 2. 非目标
- 不实现多维表格、公式计算、列排序与筛选。
- 严禁依赖 `@tauri-apps/*` 或引入非 Token 样式。

## 3. 核心契约与实现要求
1. **轻量富表格命令与插件（`packages/editor/src/tables.ts`）**：
   - 基于 `prosemirror-tables` 提供并导出完整命令集：
     - `insertTable(state, dispatch, rows = 3, cols = 3)`
     - `mergeSelectedCells(state, dispatch)` / `splitSelectedCell(state, dispatch)`
     - `addRowBefore` / `addRowAfter` / `deleteRow`
     - `addColumnBefore` / `addColumnAfter` / `deleteColumn`
     - `toggleHeaderRow` / `toggleHeaderColumn`
     - `setCellBackground(state, dispatch, color: SemanticColor)`（仅允许 8 档语义色枚举）
     - `normalizeTableState(state)`（调用 `fixTables` 保证 `TableMap` 合法且 ≤ 2 轮收敛）
   - 在 `<LyoEditor>` 中挂载 `tableEditing()` 与 `handlePaste` 粘贴清洗钩子，并在表格选区时展示表格操作工具条（合并/拆分/增删行列/表头切换/单元格底色，全用 `var(--lyo-*)` Token）。
2. **纯函数 `ClipboardNormalizer`（`packages/editor/src/clipboardNormalizer.ts`）**：
   - `normalizeClipboardHtml(html: string, schema?: Schema) -> NormalizedClipboardResult`（输出合法 ProseMirror `Node`/`Slice` 与诊断统计）与 `normalizeClipboardTsv(tsv: string, schema?: Schema)`。
   - **必须严格执行以下 6 步管线**：
     1. 优先读取 `text/html`，为空时回退 `text/plain`（检测制表符 TSV 解析为表格，否则走 Markdown 粘贴结构化）；
     2. 解析 HTML 中所有 `<style>` 规则表，按选择器（如 `.xl65`, `td.xl66`, `th` 等）将 CSS 属性展开并按优先级合并到单元格计算样式；
     3. 提取 `<table>` 拓扑，完整保留 `rowspan` / `colspan`（正整数归一化），自动补齐不规则行的缺失单元格，确保构建出的表格满足 `TableMap.get(table)` 与 `doc.check()`；
     4. **CIELAB ΔE 感知色差映射**：将 RGB / `#hex` / 常见命名色转 CIE L\*a\*b\*，与 `@lyo/design-tokens` 中浅色 7 档语义底色（及文字色）计算 ΔE；接近白色/透明（如亮度高且色度低）归一为 `"default"`，其余吸附到最近语义色；
     5. 剥离所有 `font-family`、`font-size`、`line-height`、`mso-*`、`class`、`style` 脏属性，保留粗体/斜体/下划线/删除线/链接/块内换行，并折叠连续空段落；
     6. 对最终文档执行 `fixTables` 规范化与 `doc.check()` 校验。
3. **粘贴黄金语料库（`tests/fixtures/paste/`）**：
   - 收录脱敏黄金 HTML 样本及期望断言，覆盖全部 8 类来源：
     - `excel-win`（含 `<style>.xl65{background:#FFF2CC;color:#C00000;font-weight:700;}</style>` + `rowspan`/`colspan` + `mso-*`）
     - `excel-mac`（内联 style + 合并单元格 + 不规则行补齐）
     - `wps`（合并单元格 + 语义色）
     - `feishu-table`（飞书表格 HTML）
     - `feishu-doc`（飞书富文本文档含标题/高亮/空段落）
     - `wolai`（wolai 块级复制 HTML）
     - `chrome-web`（普通网页含杂乱字号/字体/RGB）
     - `wechat`（微信公众号富文本含大量嵌套 `<span>` 与自定义行高）
   - 外加纯文本 TSV 粘贴回退测试。
4. **全量包 TypeScript 门禁加固**：
   - 统一 `pnpm.overrides` 消除 `prosemirror-model` 多版本类型冲突；
   - 为 `packages/*` 补齐 `tsconfig.json` 与 `?raw` 声明，使 `just check` 对 `apps/lyo-app` 与全部 `packages/*` 执行 `tsc --noEmit` 零错误通过。

## 4. 文件边界
- 改动限于：`package.json`、`pnpm-lock.yaml`、`justfile`、`packages/editor/`、`packages/*/tsconfig.json`、`tests/fixtures/paste/`、`tests/tables-clipboard.test.ts`。
- 严禁修改 `docs/`、`AGENTS.md`、`crates/`、`packages/doc-schema/`、`packages/design-tokens/`。

## 5. 失败模式与安全边界
- 任何畸形/错位 `rowspan`/`colspan` HTML 粘贴不得导致 `TableMap` 抛异常或破坏文档状态，必须安全修正并通过 `doc.check()`。
- 严禁在 `packages/editor` 出现任何非 Token 硬编码颜色/字号（CIELAB 映射参考色直接从 `@lyo/design-tokens` 生成的 TS 常量读取！）。

## 6. 性能影响
- 单次 100 行 Excel 表格 HTML 粘贴清洗耗时 ≤ 50 ms。

## 7. 验收条款（Acceptance Criteria）
| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-006-01` | 轻量富表格支持插入、合并/拆分单元格、行列增删、表头行/列切换与 7 档语义底色设置，并发/异常拓扑经 `fixTables` 收敛且 `doc.check()` 100% 通过 | unit |
| `AC-006-02` | `ClipboardNormalizer` 覆盖全部 8 类黄金粘贴语料（Excel Win `<style>` 类展开、Excel Mac、WPS、飞书表格/文档、wolai、Chrome、微信）及 TSV 回退，完整保留 `rowspan`/`colspan`、CIELAB ΔE 吸附语义色、清除非法样式且全部通过 `doc.check()` | unit |
| `AC-006-03` | `<LyoEditor>` 集成表格工具条与 `handlePaste` 粘贴清洗，且全量 `packages/*` + `apps/lyo-app` 通过 `just check`（含全包 `tsc --noEmit` 与 `check-tokens`） | unit |
