# Spec 020: 编辑器浮层重做、底部点击区、代码块高亮与融合风格图表块（Phase B）

- **Feature**: `F-020`
- **阶段**: P3（Opus 5.5 实机精修 Phase B）
- **状态**: 进行中

## 1. 背景与目标

彻底修复实机截图（图 1）暴露的 4 大编辑器体验硬伤：块操作菜单横向炸版与底部裁切、文档末尾为代码块/图表/表格时无法新增行、代码块选完语言不能修改/无语法高亮/误开系统自动纠错、以及 Mermaid/PlantUML 图表块原生控件粗糙且默认紫色与整体风格格格不入。

## 2. 范围与文件边界

- **允许改动**：
  - `package.json`、`pnpm-lock.yaml`、`packages/editor/package.json`（引入 `prosemirror-gapcursor`、`lowlight`、`highlight.js`）
  - `packages/design-tokens/tokens.json`、`packages/design-tokens/src/generated/*`（新增 `ui.syntax.*` 与 `ui.diagram.*` Token）
  - `packages/editor/src/{floating.ts,LyoEditor.tsx,slashMenu.ts,blockActions.ts,keymap.ts,editor.css,codeBlockView.ts,highlight/languages.ts,highlight/plugin.ts}`
  - `packages/diagrams/src/{index.ts,diagrams.css}`
  - `scripts/harness/check-startup-imports.mjs`（禁入列表追加 `lowlight`、`highlight.js`）
  - `tests/{editor.test.ts,diagrams.test.ts}`

## 3. 核心设计规格（经 Opus 5.5 定稿）

1. **统一固定定位浮层与块菜单重做（B1）**：
   - 重写 `packages/editor/src/floating.ts`：`visibleBoundary(el)` 计算窗口与全部滚动祖先交集；`computePosition({ anchor, floating, placement, fallbacks, boundary, offset, padding })` 支持自动上下/左右翻转、水平钳位与双侧放不下时返回 `maxHeight`。
   - 所有编辑器浮层（`lyo-pill`、`lyo-table-bar`、`lyo-slash`、`lyo-editor__block-menu` 及子菜单）改为 `position: fixed` + 首帧 `visibility: hidden` `useLayoutEffect` 实测宽高后定位，rAF 跟随滚动。
   - **块菜单**：220px 单列 `.lyo-menu`，行高 30px 带 16px 图标；「转换为 ▸」与「颜色 ▸」拆成独立二级子菜单（颜色面板 248px 宽，文字色 "A" 方块 + 背景色 `tint-*` 8 列整齐网格），下方为 `复制块链接 / 创建副本 / 上移 / 下移 ─ 删除（危险）`，非文本块隐藏「转换为」。
   - **选区浮条**：拖选过程中隐藏、`mouseup` 后显示，锚定选区第一行，代码块内不显示。
   - **Slash 菜单**：248px 宽、360px 最大高，分组 + 图标 + 右侧 Markdown 语法提示，中文/英文别名/拼音首字母匹配，连续 3 个无匹配字符自动关闭。
2. **wolai 同款底部点击留白区 + `prosemirror-gapcursor` + 键盘退出（B1）**：
   - `.ProseMirror` 后渲染 `.lyo-editor__tail`（`min-height: var(--lyo-size-doc-tail)`，`cursor: text`，无边框装饰）。`mousedown` 时若末尾已是空段落则直接聚焦，否则单事务末尾追加空段落并聚焦（一次撤销即可还原，不点不加）。
   - 接入 `prosemirror-gapcursor`；支持代码块 `Mod-Enter` / 末行 `ArrowDown` / 双空行 `Enter` 退出，以及原子块 NodeSelection `Enter`/`ArrowDown` 跳出。
   - 标题间距优化（H1 `space-6/space-2`、H2 `space-5/space-2`、H3 `space-4/space-1`、H4 `space-3/space-1`，首个块上边距为 0）；聚焦空段落显示「输入 / 唤起菜单」占位提示。
3. **代码块全功能 NodeView + `lowlight` 按需离线高亮 + 禁用系统纠错（B2）**：
   - `packages/design-tokens/tokens.json` 新增 `ui.syntax.*`（浅色 Primer light / 深色 GitHub dark，注释禁用斜体）。
   - `codeBlockView.ts`：单层柔和卡片，32px 顶栏（左侧可点击 `Python ▾` 语言选择按钮打开带搜索的 200px 22 门语言 `.lyo-menu`，修改单事务 `setNodeMarkup` 同步 Loro 且可撤销；右侧 hover 显现「自动换行」与「复制」按钮）。
   - `<pre>` 和 `<code>` 禁用 `spellcheck`/`autocorrect`/`autocapitalize`/`autocomplete`/`translate`，`beforeinput` 阻止 `insertReplacementText`，非 IME 输入反替换智能弯引号/破折号/省略号。支持 Tab/Shift-Tab 缩进、Enter 保持缩进、`Mod-A` 全选当前代码块。
   - `packages/editor/src/highlight/`：通过 `lowlight` + 静态 `() => import("highlight.js/lib/languages/...")` 懒加载按需分词，结果以 `Decoration.inline`（`.lyo-tok-*`）增量渲染，单块超 50k 字符降级不高亮，严禁改写 `doc.toJSON()`；`check-startup-imports.mjs` 拦截 `lowlight` / `highlight.js` 静态首屏导入。
4. **单层卡片图表块 + Lyo 柔和主题（B3）**：
   - `packages/design-tokens/tokens.json` 新增 `ui.diagram.*`（浅/深双套）；`packages/diagrams/src/index.ts` 使用 `theme: "base"` + 从 `@lyo/design-tokens` TS 常量传入字面 hex 的 `themeVariables`（绝不传 `var(--...)`）+ `DIAGRAM_THEME_VERSION = "lyo-base-1"` 写入缓存 key；PlantUML 源码前置 `plantumlSkin(theme)`。
   - 图表块去三层嵌套为单层圆角卡片；去掉原生 `<select>` 与 `<textarea>` resize 拖把，提供 `预览 / 分栏 / 代码` 三态（已有有效内容默认「预览」态 hover 浮现小工具栏，空图表默认「分栏」并自动聚焦，双击预览进分栏，失焦成功渲染自动回预览），源码区同样关闭系统纠错、支持 Tab 插 2 空格、300ms 防抖、出错保留旧 SVG 淡化 + 底部错误条。

## 4. 验收标准（AC）

| AC | 描述 | 验证方式 |
|---|---|---|
| `AC-020-01` | `floating.ts` `computePosition` 通过下方翻上方、左右钳位、双向溢出返回 `maxHeight`、子菜单向左翻转 4 类单测；块菜单改为单列子菜单（转换/颜色）无横排炸版与底部裁切 | unit (Vitest) |
| `AC-020-02` | `.lyo-editor__tail` 点击时：末块为空段落不重复新增、末块为代码块/图表时单事务追加空段落且一次 Undo 还原；`prosemirror-gapcursor` 与键盘退出代码块生效 | unit (JSDOM) |
| `AC-020-03` | `codeBlockView` 支持随时切换 22 门语言（可撤销且 Loro 同步）、自动换行与复制；禁止 `spellcheck`/`autocorrect` 并拦截 `insertReplacementText` 与弯引号 | unit (JSDOM) |
| `AC-020-04` | `lowlight` 按需加载渲染 `.lyo-tok-*` Decoration 高亮且不改变 `doc.toJSON()`；`check-startup-imports` 拦截 `lowlight`/`highlight.js` 静态首屏导入 | unit + harness |
| `AC-020-05` | 图表块单层卡片支持「预览/分栏/代码」三态切换与自定义菜单；Mermaid `theme: "base"` 仅传字面色值不含 `var(`，缓存 key 含主题版本与明暗态 | unit (Vitest) |
