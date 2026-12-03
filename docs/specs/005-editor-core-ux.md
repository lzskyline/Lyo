# Spec 005: 飞书级受约束块编辑器、Markdown 唤出、斜杠菜单、块手柄、浮动工具栏与 IME/按键矩阵

- **Feature**: `F-005`
- **Phase**: `P1`
- **状态**: `done`

## 1. 目标
在 `packages/editor` 落地完整可用的飞书级受约束 ProseMirror + Loro 块编辑器（React `<LyoEditor>`），严格由 `@lyo/doc-schema` 与 `@lyo/design-tokens` 驱动，实现 Markdown 单向唤出、拼音首字母斜杠菜单、悬停块手柄、选区浮动工具栏、`@`/`[[` 页面引用、Loro 本机 Undo、中文 IME 护栏，以及数据驱动的按键确定性矩阵测试。

## 2. 非目标
- 不在本任务中实现 Excel/WPS/飞书剪贴板合并单元格高级清洗器（留待 `F-006`，但本任务 Schema 完整包含 `table`/`table_row`/`table_header`/`table_cell`）。
- 不在本任务中实现真实 Mermaid/PlantUML 沙箱组件挂载（留待 `F-008`，本任务提供 `diagram` 节点与渲染插槽 `renderDiagramSlot`）。
- 不提供 Markdown 源码切换模式，不提供自由字号/字体/行距/RGB 拾色器。
- 严禁依赖 `@tauri-apps/*` 或 `window.__TAURI__`。

## 3. 核心能力与接口契约
1. **单源受约束 Schema（`packages/editor/src/schema.ts`）**：
   - 基于 `@lyo/doc-schema` 构建完整 ProseMirror `Schema`，覆盖全部 PRD 块节点（`paragraph`, `heading(1-4)`, `bullet_list`, `ordered_list`, `list_item`, `task_list`, `task_item`, `blockquote`, `callout`, `toggle`, `horizontal_rule`, `code_block`, `table`, `table_row`, `table_header`, `table_cell`, `image`, `file_attachment`, `diagram`, `math_block`, `unknown_block`, `hard_break`, `text`）与行内标记（`bold`, `italic`, `underline`, `strike`, `code`, `link`, `text_color`, `bg_color`, `math_inline`, `page_mention`）。
   - 颜色属性仅接受 `@lyo/doc-schema` 中的 8 档枚举（`default` + 7 语义色），非法值归一化为 `default`。
   - 未知节点经 `parseDocumentJson` 映射为 `unknown_block` 并原样保留 `original_type` 与 `raw`。
2. **Markdown 单向唤出与粘贴结构化（`packages/editor/src/inputRules.ts`）**：
   - 块级触发：`# `～`#### `、`- ` / `* `、`1. `、`[] ` / `[ ] ` / `[x] `、`> `、`---`、```` ```lang ````、```` ```mermaid ````、```` ```plantuml ````、`$$`。
   - 行内触发：`**bold**`、`*italic*`、`~~strike~~`、`` `code` ``、`[text](url)`、`$math$`。
   - IME 组合输入期间（`compositionstart`～`compositionend`）禁止触发 InputRules，并经 `ImeRemoteUpdateQueue` 暂缓应用远端 Loro update。
   - 粘贴纯 Markdown 文本自动结构化为块并折叠连续空段落（绝不产生多余空段落撑间距）。
3. **数据驱动按键确定性矩阵（`packages/editor/src/keymap.ts` + `tests/fixtures/editor/keymatrix.yaml`）**：
   - 覆盖 `Enter`、`Shift+Enter`、`Backspace`、`Tab`、`Shift+Tab` 在段落、H1–H4、有序/无序列表、待办、引用、Callout、折叠块、代码块内的光标首/中/尾/空块行为。
   - `Enter`：新建同类语义块；空列表项/待办退出列表回正文；标题末尾回正文；代码块内插入换行。
   - `Shift+Enter`：块内软换行（`hard_break`）。
   - 块首 `Backspace`：先降级格式（H1-H4 → 段落，列表/待办/引用/Callout → 提升为段落），再与上一块合并。
   - `Tab`/`Shift+Tab`：列表缩进/反缩进；代码块内插入/移除 2 空格缩进。
   - 撤销/重做只用 Loro `UndoManager`，禁止挂载 ProseMirror `history`。
4. **飞书式交互组件与严格 Token 样式（`packages/editor/src/`）**：
   - **斜杠菜单 `/`（`slashMenu.ts` + 组件）**：全块列表，支持中文、英文、全拼与拼音首字母检索（如 `/bg` 命中表格、`/bt` 命中标题、`/dm` 命中代码块、`/db` 命中待办、`/zd` 命中折叠块、`/mm` 命中 Mermaid、`/pu` 命中 PlantUML）。
   - **双链菜单 `@` / `[[`**：调用外部注入的页面检索回调插入 `page_mention`（支持 `#heading` 锚点）。
   - **悬停块手柄 `⋮⋮`**：支持拖拽/上移/下移排序、块菜单（转换为、7 档文字色与底色、复制块链接、复制块、删除块）。
   - **选区浮动工具栏**：粗体、斜体、下划线、删除线、行内代码、链接、语义文字色与底色、转换块类型。
   - **`<LyoEditor>` React 组件**：接收 `docId`, `initialSnapshot`, `readOnly`, `widthMode`（`standard` | `wide`）, `onLocalUpdate`, `onQueryPages`, `onOutlineChange`, `renderDiagramSlot`；所有 CSS 严格只使用 `var(--lyo-*)`（通过 `check-tokens`）。
   - 保持现有 `packages/editor/src/index.ts` 中 Spike ① 导出符号兼容，不破坏 `tests/spikes.test.ts`。

## 4. 文件边界
- 改动限于：`package.json`、`pnpm-lock.yaml`、`packages/editor/`、`tests/fixtures/editor/keymatrix.yaml`、`tests/editor.test.ts`。
- 严禁修改 `docs/`、`AGENTS.md`、`crates/`、`packages/doc-schema/`、`packages/design-tokens/`、`apps/`。

## 5. 失败模式与安全边界
- 严禁在 `packages/editor` 出现硬编码颜色/字号/行高/字体族（`check-tokens` 必过）。
- 严禁引用 `@tauri-apps/*` 或 `window.__TAURI__`（`check-architecture` 必过）；严禁静态导入 `mermaid`/`@plantuml/core`/`katex`（`check-startup-imports` 必过）。
- `readOnly = true` 时禁止任何文档事务修改。

## 6. 性能影响
- 保持单次按键事务 P95 ≤ 8 ms；不引入启动期重型图表/公式包。

## 7. 验收条款（Acceptance Criteria）
| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-005-01` | 受约束 Schema 完整覆盖 `@lyo/doc-schema` 全部节点/标记/7 档语义色，拒绝自由样式，未知节点保留为 `unknown_block`，`readOnly` 阻止写入 | unit |
| `AC-005-02` | 全部 Markdown 块级与行内 InputRules 及 Markdown 粘贴自动结构化（含折叠连续空段落）验证通过，且无源码模式 | unit |
| `AC-005-03` | `tests/fixtures/editor/keymatrix.yaml` 数据驱动按键矩阵（Enter/Shift+Enter/Backspace/Tab/Shift+Tab × 块类型 × 光标位置）100% 通过 | unit |
| `AC-005-04` | 中文 IME 组合期间抑制 InputRules 且暂缓远端 Loro update，组合结束后原子合并不断字不重复；Loro Undo 只撤销本机操作 | unit |
| `AC-005-05` | 斜杠菜单拼音首字母检索（如 `/bg`、`/dm`、`/db`、`/zd`、`/pu`）、`@`/`[[` 页面引用、块手柄操作（转换/移动/复制/删除）与浮动工具栏交互全部实测通过，且样式 100% 通过 `check-tokens` | unit |
