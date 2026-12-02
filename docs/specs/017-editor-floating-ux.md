# F-017：飞书级所见即所得编辑器悬浮层与全块排版

- **Feature**: `F-017`
- **阶段**: P3（美学与交互重构阶段 2/3）
- **设计来源**: Claude Opus 5.5 (`xhigh`) 只读视觉评审蓝图 §4 & §6
- **前置依赖**: `F-016`（使用 `packages/design-tokens` 生成的 `--lyo-*` 双主题变量与 `packages/design-tokens/src/icons.ts` 离线 SVG 图标库）

---

## 1. 目标与范围

彻底消除编辑器顶部的 in-flow 工具栏跳动、挤压竖排表格按钮、英文色名文本按钮、静态右上角重叠的 `⋮⋮` 手柄，以及缺失的块级视觉样式，打造**飞书文档 × Craft 级别的无干扰所见即所得编辑画布**：

1. **零布局位移的悬浮层架构 (`packages/editor/src/floating.ts`)**：所有悬浮层（选区 Pill、表格悬浮栏、左槽块手柄、Slash/Mention 菜单）均以 `position: absolute` 挂载在 `.lyo-editor__shell` 内部（不 Portal 到 `document.body`，确保暗色主题变量继承），支持边界钳制、上方不足自动翻转与 JSDOM 安全回退。
2. **悬浮文本格式工具栏 (Selection Pill)**：仅在非空文本选区出现，贴近选区上方 8px，支持粗体/斜体/下划线/删除线/行内代码/链接/文字与背景颜色（圆形语义色块 Popover，中文标签），精确的 `aria-pressed` 激活态与 `onMouseDown={e => e.preventDefault()}` 保护 ProseMirror 选区。
3. **上下文悬浮表格工具栏 (Floating Table Bar) + 表格渲染精修**：仅在光标或 `CellSelection` 位于表格内时悬浮在表格上方（单行 `flex-wrap: nowrap`，零竖排挤压、零横向溢出），全部表格操作保留并以图标按钮+中文 `aria-label`/`data-tooltip` 呈现，单元格底色改为圆形柔和色块选择器（移除 `default gray red orange...` 英文按钮）；补全 `td/th[data-background="..."]` 8 色双主题 CSS 与圆角表格/表头浅底/选区高亮。
4. **左侧槽块手柄 (Left-Gutter `+` & `⋮⋮`) + 可同步块事务**：彻底移除右上角静态 `⋮⋮`；左槽 `+`（插入空段并触发 Slash）与 `⋮⋮`（块菜单：转换、颜色、复制块链接、创建副本、上移、下移、删除）跟随 hover/focus 顶层块定位在正文左槽，永不遮挡内容；在 `blockActions.ts` 加法新增 `moveBlockTransaction`、`setBlockSemanticColorTransaction`、`convertBlockTransaction`（经 `view.dispatch` 写入以支持 Loro 同步与撤销，并修复下移无操作问题；既有函数签名和行为一字不动）。
5. **升级版 Slash 命令菜单与 Toggle 展开修复**：支持 `ArrowUp`/`ArrowDown` 循环高亮、`Enter` 执行高亮项、`Escape` 关闭与 `aria-activedescendant` 同步（保留旧单参 `createSlashMenuPlugin(onMenu)` 兼容）；4 组分组展示 + 图标 + Markdown 快捷提示，新增二级标题/三级标题（排在“标题”之后保证 `/bt` 首项仍为 H1），隐藏内部“未知块”（`visibleSlashMenu`）；修复 Toggle 插入默认折叠无内容可见缺陷（改为 `open: true`）。
6. **全块级 `editor.css` 排版精修**：标题 H1–H4 节奏与字重、飞书卡片式 4 色/7 色 tint Callout、自定义勾选框 TaskList、圆角代码块卡片与语言角标、引用/分割线/行内代码/页面引用胶囊/附件卡片/数学块/图表容器（`.lyo-diagram-block` 与 `pre[data-type="diagram"]`）/未知块提示卡，全部 100% 消费 `--lyo-*` Token。

### 非目标
- 不新增 `prosemirror-commands`、`prosemirror-schema-list` 或语法高亮库等新依赖（不触碰 ADR 红线）。
- 不修改 `schema.ts` 的节点/Mark 序列化语义与 `toDOM`/`parseDOM` 契约。
- 不修改现有 `convertBlock`/`moveBlock`/`duplicateBlock`/`deleteBlock` 的函数签名和既有测试行为。

---

## 2. 模块设计与文件边界

### 2.1 新增文件
1. **`packages/editor/src/Icon.tsx`**：与 `@lyo/ui` 等价的轻量 React `<Icon />` 组件（从 `../../design-tokens/src/icons` 相对导入，严禁反向依赖 `@lyo/ui`），并导出 `createIconElement(name, size)`（使用 `<template>` 解析 `iconMarkup`，不调用 `createElementNS("http://...")`）。SVG 强制带 `aria-hidden="true"`、`focusable="false"`，严禁 `<title>`。
2. **`packages/editor/src/floating.ts`**：纯函数几何与定位模块：
   - `safeCoords(view, pos): Box | null`（try/catch 包裹 `view.coordsAtPos`，JSDOM 返回 `null` 时浮层仍渲染并加 `data-fallback="true"` 落于 `top: 0; left: 0`）；
   - `clamp(value, min, max)`、`scrollParent(el)`、`placeAbove(anchor, size, shell, visible, gap = 8)`（居中、8px 钳制、上方不足翻至下方）。
3. **`packages/editor/src/blockHandle.ts`**：左槽块命中与纵轴首行对齐纯函数（`posAtCoords` 必加 try/catch；左槽 `left` 落在正文左外侧 8px，宽度 `var(--lyo-size-gutter)` = 48px，永不遮挡正文）。
4. **`packages/editor/src/colors.ts`**：导出 `semanticColorLabels: Record<SemanticColor, string>`（`default: "默认"`, `gray: "灰色"`, `red: "红色"`, `orange: "橙色"`, `yellow: "黄色"`, `green: "绿色"`, `blue: "蓝色"`, `purple: "紫色"`），供选区色板、表格底色与块菜单共用；底层写入值仍保持英文语义名不变。

### 2.2 修改文件
1. **`packages/editor/src/slashMenu.ts`**（加法扩展）：
   - 导出 `SlashMenuGroup = "basic" | "list" | "diagram" | "layout"`、`slashMenuGroupLabels`、`visibleSlashMenu(query)`。
   - `SlashMenuItem` 新增可选字段 `level?: 1 | 2 | 3`、`group?: SlashMenuGroup`、`icon?: IconName`、`hint?: string`、`hidden?: boolean`。
   - 新增“二级标题”（`type: "heading"`, `level: 2`, `aliases: ["h2", "二级标题", "标题2"]`, `initials: "bt2"`, `hint: "##"`）和“三级标题”（`type: "heading"`, `level: 3`, `aliases: ["h3", "三级标题", "标题3"]`, `initials: "bt3"`, `hint: "###"`），**必须排在“标题”之后**，确保按 type 匹配或 `/bt` 首项仍为 H1。
   - `createSlashBlock`：heading 使用 `level: item.level ?? 1`；toggle 改为 `{ open: true, summary: null }`。
   - “未知块”设 `hidden: true`（保留在 `slashMenuItems` 中，`executeSlashCommand(..., "unknown_block")` 仍可用，但 `visibleSlashMenu` 过滤掉它）。
   - `createSlashMenuPlugin(onChange, onConfirm?, onNavigate?)`：新增可选第三参数 `onNavigate?: (delta: 1 | -1, trigger: MenuTrigger) => boolean`；仅在传入 `onNavigate` 时拦截 `ArrowDown` / `ArrowUp`，未传入时返回 `false` 保持旧测试契约完全不变。
2. **`packages/editor/src/blockActions.ts`**（仅加法）：
   - 新增 `moveBlockTransaction(state, fromIndex, toIndex): Transaction | null`：正确支持上移与下移（含双块文档中 `moveBlockTransaction(state, 0, 1)` 交换两块顺序！实现上删除原块后将目标位置计算为插入到 `toIndex` 处，使下移真正生效），返回 `Transaction` 供 `view.dispatch` 同步到 Loro 并入撤销栈。
   - 新增 `setBlockSemanticColorTransaction(state, index, color, background?): Transaction | null`：对 callout 节点更新 `tone` 属性，对普通块增删 `text_color`/`bg_color` mark（选 `"default"` 时移除对应 mark），返回 `Transaction`。
   - 新增 `convertBlockTransaction(state, index, type, attrs?): Transaction | null`：文本块互转用 `tr.setBlockType`，包裹型（`blockquote`/`callout`/`bullet_list`/`ordered_list`/`task_list`）使用 `prosemirror-transform` 的 `findWrapping` + `tr.wrap`，不可安全转换时返回 `null` 而不抛 `RangeError`。
   - 既有 `convertBlock` / `moveBlock` / `duplicateBlock` / `deleteBlock` / `copyBlockLink` / `setBlockSemanticColor` 签名和既有行为保持不变。
3. **`packages/editor/src/LyoEditor.tsx`**：
   - 悬浮层互斥规则：`readOnly` 隐藏全部；`view.composing` 隐藏 Pill 与手柄；Slash/Mention 打开时隐藏 Pill/表格栏/手柄；`CellSelection` 或表格内空选区显示表格栏；非空文本选区（非代码/图表/数学节点、非 `NodeSelection`）显示选区 Pill。
   - **选区 Pill**（`.lyo-editor__toolbar.lyo-pill[role="toolbar"][aria-label="文本格式"]`）：粗体/斜体/下划线/删除线/行内代码/链接（原位输入应用/移除链接，不写任何 `http(s)://` 字面量）/颜色 Popover（文字颜色 + 背景颜色双 `radiogroup`，各 8 个圆形 `.lyo-swatch[role="radio"]` 中文标签）。所有按钮带 `onMouseDown={e => e.preventDefault()}`；`aria-pressed` 由 `markActive`（选区内所有文本均含该 mark）计算。
   - **表格悬浮栏**（`.lyo-editor__toolbar.lyo-editor__table-toolbar.lyo-table-bar[role="toolbar"][aria-label="表格操作"]`）：单行分组图标按钮（在上方插入行 / 在下方插入行 / 在左侧插入列 / 在右侧插入列 | 删除行 / 删除列 | 合并单元格 / 拆分单元格 | 切换标题行 / 切换标题列 | 单元格背景色 Popover），禁用态通过空跑 `command(state)` 计算，`aria-pressed` 反映首行/首列标题态；单元格背景 Popover 内为 8 个 `.lyo-swatch[role="radio"]` 中文标签，DOM 中不再出现 `default/gray/red/orange/yellow/green/blue/purple` 英文按钮文本！
   - **左槽块手柄**（`.lyo-gutter`）：彻底移除静态右上角 `⋮⋮`；包含 `+`（`aria-label="插入块"`，点击在当前块下方插空段并输入 `/` 唤起 Slash，`Alt` 点击在上方插入）与 `⋮⋮`（`.lyo-editor__block-handle[aria-label="块操作"]`，点击打开 `.lyo-popover.lyo-editor__block-menu[role="menu"]`：转换为…、颜色…、复制块链接、创建副本、上移、下移、删除）。
   - **Slash / Mention 菜单**：维护 `activeIndex` + `activeIndexRef`，接入 `onNavigate` 实现 `ArrowUp`/`ArrowDown` 循环、Enter 执行高亮项、`Escape` 关闭，以及 `view.dom` 的 `aria-activedescendant` / `aria-controls` 同步；Slash 空查询按 4 组渲染（分组标题用 `div`，严禁 `h2`/`ul`/`li`！），有查询时扁平渲染与 `visibleSlashMenu(query)` 顺序一致；Mention 菜单保持纯文本 `menuitem`（首个匹配项 `textContent` 精确为目标页标题，不含 hint/多余文本），关闭即卸载！
4. **`packages/editor/src/editor.css`**：
   - 全量精修文档排版与块样式，100% 消费 `--lyo-*` Token（严禁 `#hex`、`rgb()/rgba()/hsl()/hsla()`、`font-size: Npx`、裸数字 `line-height` 与任何 `font-family:`！）：
     - `.lyo-editor` 透明底继承画布；段落/标题 H1–H4 节奏与 `--lyo-heading-leading-1..4`；
     - 圆角固定布局表格 + 表头 `surface-subtle` + `td/th[data-background="gray|red|orange|yellow|green|blue|purple"]` 8 色双主题底色 + `.selectedCell` 高亮；
     - 飞书卡片式 Callout（`div[data-type="callout"]` 含 `data-tone` 全部语义 tint 底色 + 左侧图标位 + 内描边）；
     - TaskList 自定义勾选框（保留真实 `<input type="checkbox" aria-label="切换待办状态">`）+ 已完成淡化删除线；
     - 代码块圆角卡片 `pre:not([data-type])` + 语言角标 `::before`；
     - Toggle 折叠块 `details[data-type="toggle"]` 隐藏默认 summary 并绘制左三角（展开旋转 90°）；
     - 引用、分割线、行内代码（`var(--lyo-type-code-inline)`）、链接、Page Mention 胶囊、图片占位、附件卡片、数学块、图表容器（`.lyo-diagram-block` 与 `pre[data-type="diagram"]`）、未知块虚线提示卡；
     - `.lyo-pill`、`.lyo-table-bar`、`.lyo-swatch`、`.lyo-gutter`、`.lyo-slash`、`.lyo-popover` 完整样式。

---

## 3. 工程红线与既有测试契约（必查）

1. **编辑器 Chrome DOM 纯净约束**：`.lyo-editor__shell` 内的全部悬浮 Chrome（Pill、表格栏、左槽手柄、块菜单、Slash/Mention 菜单）**严禁使用 `h2`、`ul`、`li`**；关闭的菜单必须从 DOM 卸载（不得用 `hidden` 保留）；Mention 菜单项文本不得掺入 hint 或图标文本。
2. **Design Tokens 与离线门禁**：`packages/editor/**` 全文（含注释）零 `#hex`、零 `rgb()/rgba()/hsl()/hsla()`、零 `font-size: Npx`、零裸数字 `line-height`、零 `font-family:`、零非白名单 `https?://` URL、零 `xmlns`、零 data-URI SVG。
3. **不打破既有测试**：`tests/editor.test.ts` 与 `tests/tables-clipboard.test.ts` 全部既有测试 100% 保持通过，不得弱化任何断言。

---

## 4. 验收标准（Acceptance Criteria）

- **AC-017-01**: 选区 Pill（`[role="toolbar"][aria-label="文本格式"]`）仅在非空文本选区出现，绝对定位在选区上方 8px（越界翻转或钳制，JSDOM 安全回退），不引起正文布局位移；支持 B/I/U/S/行内代码/链接/文字色与背景色圆形色块，`aria-pressed` 精确反映选区激活态，所有按钮 `mousedown` `defaultPrevented` 保护选区。
- **AC-017-02**: 表格悬浮栏（`[role="toolbar"][aria-label="表格操作"]`）仅在光标位于表格内时出现，单行不换行；保留全部既有表格命令并正确反映禁用/表头按下态；单元格背景色改为中文圆形色块选择器且 DOM 中不存在英文色名按钮文本；`editor.css` 完整提供 `td/th[data-background="..."]` 语义底色规则。
- **AC-017-03**: 移除静态右上角 `⋮⋮`；左槽手柄（`aria-label="插入块"` 与 `aria-label="块操作"`）跟随 hover/focus 块定位在正文左槽且不遮挡内容；块菜单提供转换、颜色、复制块链接、创建副本、上移、下移、删除操作。
- **AC-017-04**: Slash 与 Mention 菜单支持 `ArrowUp`/`ArrowDown` 循环高亮、`Enter` 执行高亮项、`Escape` 关闭，并同步 `aria-activedescendant`；仅以单参数挂载 `createSlashMenuPlugin(onMenu)` 时不拦截方向键，保持向后兼容。
- **AC-017-05**: Slash 菜单按 4 组渲染并带图标与 Markdown 提示，隐藏内部“未知块”（`visibleSlashMenu("")` 不含未知块）；`/bt` 首项仍为 H1，新增“二级标题”“三级标题”执行后分别生成 `level: 2` / `level: 3`。
- **AC-017-06**: Slash 插入折叠块（Toggle）后默认 `attrs.open === true`，内容立即可见并配合折叠箭头样式渲染。
- **AC-017-07**: Callout 语义 tint 卡片、TaskList 自定义复选框与完成态、圆角代码块卡片、Page Mention 胶囊、附件卡片、Math/Diagram 容器与未知块提示卡全部按 `--lyo-*` 双主题规则渲染且通过 `check-tokens` 与 `check-offline`。
- **AC-017-08**: 新增 `moveBlockTransaction`（含双块文档 `0 -> 1` 正确交换顺序）、`setBlockSemanticColorTransaction` 与 `convertBlockTransaction` 均返回 `Transaction` 经 `view.dispatch` 生效以接入 Loro 同步与撤销栈，且不破坏既有 `blockActions` 函数签名与行为。
- **AC-017-09**: 编辑器全部悬浮层 DOM 纯净（不含 `h2`/`ul`/`li`，关闭即卸载，Mention 首个 `menuitem` 精确匹配目标页标题），且全量 `just verify` 与 `check-specs --verify-ac F-017` 通过。
