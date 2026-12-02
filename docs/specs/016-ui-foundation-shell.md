# F-016：现代飞书级 UI 设计基座与三栏 macOS 工作区外壳

- **Feature**: `F-016`
- **阶段**: P3（美学与交互重构阶段 1/3）
- **设计来源**: Claude Opus 5.5 (`xhigh`) 只读视觉评审蓝图（基于 1440×900 实拍四图与源码交叉审计）
- **前置依赖**: `F-013`

---

## 1. 目标与范围

将 Lyo 的设计 Token 基座与三栏桌面工作区外壳从工程原型提升为**安静、紧凑、以内容为主角**的原生级 macOS Sequoia × 飞书文档 × Craft × Linear 桌面体验：

1. **Design Tokens 只做加法扩展**：在 `packages/design-tokens/tokens.json` 中新增顶层 `ui` 组（浅/暗双主题表面层级、前景阶梯、半透明 hairline 边框、飞书克制蓝主色、状态色、Callout 柔和 tint、5 级阴影、圆角/间距/微排版/行高/动效/层级/布局尺寸共 129 个变量），升级 `generate.mjs` 并重新生成 `tokens.{css,ts,typ}`。
2. **零依赖离线 SVG 图标体系**：新增 `packages/design-tokens/src/icons.ts` 与 `packages/ui/src/Icon.tsx`（16×16 viewBox、1.5px stroke、圆角端点），全面替换顶栏/侧栏/状态栏/弹窗关闭按钮中的粗糙 Unicode 字符（`☰ ◫ ＋ ⋯ ▤ × › ⌄`）；将 `packages/ui/src/index.tsx` 中全部 6 处按钮上的 `.lyo-icon` 类名迁移为 `.lyo-icon-btn`，释放 `.lyo-icon` 专指 SVG。
3. **三栏 Sequoia/飞书外壳重构**：侧栏通高栅格（44px 顶栏、256px 侧栏、240px 右栏、28px 状态栏），顶栏滚动后才现 hairline、克制面包屑、图标按钮组与 3 态键盘可达分段主题控件（取代原生 `<select>`）。
4. **左侧导航栏树行对齐与浮动 Popover**：统一三分区（置顶收藏/最近访问/全部页面）行网格，消除 28px 缩进错位；Hover/Focus 才浮现 `+`（新建子页）与 `⋯`（改为 Portal 到 `.lyo-workspace` 内 `.lyo-layer` 的绝对/固定定位浮动 Popover，彻底消除行内展开推挤列表抖动）；底部固定回收站入口与计数徽标。
5. **底部状态栏健康胶囊 + 右栏飞书细轨道大纲 + 响应式抽屉 + 极细滚动条**：重构 28px 状态栏健康点与右对齐等宽时间、右栏细轨道大纲与层级归一、`<1280px` 右栏浮层卡片 / `<900px` 侧栏抽屉、全局 `.lyo-scroll` 细滚动条与 `prefers-reduced-motion` 降级。
6. **Vite 开发模式预构建修复**：在 `apps/lyo-app/vite.config.ts` 中配置 `optimizeDeps: { exclude: ["loro-crdt"], esbuildOptions: { target: "esnext" } }`，使 `pnpm --filter @lyo/app dev` 在 `loro-crdt` top-level await 下无报错启动。

### 非目标（留待后续 Feature 或 Backlog）
- 编辑器悬浮工具条、表格底色、左槽手柄、Slash 菜单与块级 `editor.css` 重写 → 归属 `F-017`。
- Dialog 骨架、3 Tab 同步与备份弹窗、卡片化导入导出、Spotlight ⌘K、历史/回收站抽屉与 Toast 栈 → 归属 `F-018`（本轮 F-016 仅把弹窗关闭按钮的 `×` 换为 `<Icon name="close" />` 并将 `.lyo-icon` 迁为 `.lyo-icon-btn`，其余弹窗布局留给 F-018，不破坏现有弹窗功能与样式）。
- 已知非视觉功能改进 `B-1`…`B-6` 已登记在 `docs/roadmap/features.json` `backlog`，本轮不顺手修改。

---

## 2. Design Tokens 加法扩展（`packages/design-tokens`）

### 2.1 `packages/design-tokens/tokens.json`

既有顶层键（`grid`、`colors`、`typography`、`fonts`、`semantic`）**一字不动**。在 `fonts` 之后新增顶层 `ui` 组：

- `{ "light": "...", "dark": "..." }` 表示双主题变量（同时写入 `:root` 与 `[data-theme="dark"]`）。
- 字符串表示静态变量（仅写入 `:root`）。
- 键名 `"DEFAULT"` 输出为 `--lyo-<组>`（例如 `accent.DEFAULT` -> `--lyo-accent`）；其余输出 `--lyo-<组>-<键>`。

```json
"ui": {
  "surface": {
    "canvas":   { "light": "#FFFFFF",   "dark": "#1B1C1F" },
    "sidebar":  { "light": "#F7F8FA",   "dark": "#161719" },
    "elevated": { "light": "#FFFFFF",   "dark": "#25262A" },
    "subtle":   { "light": "#F5F6F7",   "dark": "#212226" },
    "sunken":   { "light": "#EFF0F2",   "dark": "#121315" },
    "hover":    { "light": "#1F23290D", "dark": "#FFFFFF0D" },
    "active":   { "light": "#1F232917", "dark": "#FFFFFF17" },
    "selected": { "light": "#3370FF14", "dark": "#4C82FF24" }
  },
  "fg": {
    "primary":   { "light": "#1F2329", "dark": "#E6E8EB" },
    "secondary": { "light": "#646A73", "dark": "#A3A8B0" },
    "tertiary":  { "light": "#8F959E", "dark": "#72777F" },
    "disabled":  { "light": "#BBBFC4", "dark": "#4B4F56" },
    "on-accent": { "light": "#FFFFFF", "dark": "#FFFFFF" },
    "link":      { "light": "#3370FF", "dark": "#6E9BFF" }
  },
  "border": {
    "hairline": { "light": "#1F232914", "dark": "#FFFFFF12" },
    "default":  { "light": "#1F232924", "dark": "#FFFFFF1F" },
    "strong":   { "light": "#1F23293D", "dark": "#FFFFFF33" }
  },
  "accent": {
    "DEFAULT":      { "light": "#3370FF",   "dark": "#3B74F2" },
    "hover":        { "light": "#4E83FD",   "dark": "#4F82F5" },
    "pressed":      { "light": "#245BDB",   "dark": "#2F63D6" },
    "subtle":       { "light": "#3370FF14", "dark": "#4C82FF24" },
    "subtle-hover": { "light": "#3370FF1F", "dark": "#4C82FF33" },
    "text":         { "light": "#245BDB",   "dark": "#8FB0FF" },
    "ring":         { "light": "#3370FF59", "dark": "#4C82FF80" },
    "selection":    { "light": "#3370FF2E", "dark": "#4C82FF4D" }
  },
  "status": {
    "success":        { "light": "#2EA121",   "dark": "#4CC76A" },
    "success-subtle": { "light": "#2EA12114", "dark": "#4CC76A24" },
    "warning":        { "light": "#F5A00A",   "dark": "#FFB340" },
    "warning-subtle": { "light": "#F5A00A1A", "dark": "#FFB34024" },
    "danger":         { "light": "#F54A45",   "dark": "#FF6B66" },
    "danger-subtle":  { "light": "#F54A4514", "dark": "#FF6B6624" },
    "offline":        { "light": "#8F959E",   "dark": "#72777F" }
  },
  "tint": {
    "gray":   { "light": "#F2F3F5", "dark": "#FFFFFF0F" },
    "red":    { "light": "#FEF0F0", "dark": "#FF6B661F" },
    "orange": { "light": "#FEF3EA", "dark": "#FF9A4D1F" },
    "yellow": { "light": "#FFF8E0", "dark": "#FFC94D1C" },
    "green":  { "light": "#EEF8F1", "dark": "#4CC76A1F" },
    "blue":   { "light": "#EEF4FF", "dark": "#4C82FF24" },
    "purple": { "light": "#F5F0FE", "dark": "#A881FF24" }
  },
  "field":     { "bg": { "light": "#FFFFFF", "dark": "#18191C" } },
  "tooltip":   { "bg": { "light": "#1F2329", "dark": "#3A3B40" },
                 "fg": { "light": "#FFFFFF", "dark": "#F2F3F5" } },
  "scrollbar": { "thumb":       { "light": "#1F232929", "dark": "#FFFFFF26" },
                 "thumb-hover": { "light": "#1F23294D", "dark": "#FFFFFF47" } },
  "overlay":   { "scrim": { "light": "#0F111438", "dark": "#0000008C" } },
  "shadow": {
    "xs":     { "light": "0 1px 2px #1F23290D", "dark": "0 1px 2px #00000052" },
    "sm":     { "light": "0 1px 2px #1F23290F, 0 0 0 1px #1F232914",
                "dark":  "0 1px 2px #00000052, 0 0 0 1px #FFFFFF0F" },
    "md":     { "light": "0 6px 16px #1F232914, 0 1px 3px #1F23290F, 0 0 0 1px #1F232914",
                "dark":  "0 8px 24px #00000066, 0 0 0 1px #FFFFFF14" },
    "lg":     { "light": "0 18px 48px #1F23291F, 0 4px 12px #1F232914, 0 0 0 1px #1F232914",
                "dark":  "0 24px 64px #0000008C, 0 0 0 1px #FFFFFF17" },
    "drawer": { "light": "-12px 0 32px #1F232914, -1px 0 0 #1F232914",
                "dark":  "-12px 0 40px #00000073, -1px 0 0 #FFFFFF12" }
  },
  "radius":  { "xs": "4px", "sm": "6px", "md": "8px", "lg": "10px", "xl": "12px", "pill": "999px" },
  "space":   { "half": "2px", "1": "4px", "2": "8px", "3": "12px", "4": "16px", "5": "20px",
               "6": "24px", "8": "32px", "10": "40px", "12": "48px", "16": "64px" },
  "type":    { "11": "11px", "12": "12px", "13": "13px", "14": "14px", "15": "15px", "16": "16px",
               "18": "18px", "22": "22px", "28": "28px", "32": "32px", "code-inline": "0.875em" },
  "leading": { "11": "16px", "12": "18px", "13": "20px", "14": "22px", "15": "24px", "16": "24px",
               "18": "26px", "22": "30px", "28": "36px", "32": "40px", "code": "22px" },
  "heading-leading": { "1": "1.35", "2": "1.38", "3": "1.42", "4": "1.5" },
  "weight":  { "regular": "400", "medium": "500", "semibold": "600", "bold": "700" },
  "font":    { "ui": "-apple-system, BlinkMacSystemFont, PingFang SC, Hiragino Sans GB, Helvetica Neue, sans-serif" },
  "opacity": { "disabled": "0.45", "muted": "0.64" },
  "duration":{ "fast": "120ms", "base": "180ms", "slow": "240ms" },
  "ease":    { "standard": "cubic-bezier(0.2, 0, 0, 1)", "out": "cubic-bezier(0.16, 1, 0.3, 1)",
               "in": "cubic-bezier(0.4, 0, 1, 1)" },
  "z":       { "gutter": "20", "toolbar": "30", "drawer": "40", "popover": "50", "toast": "60", "tooltip": "70" },
  "size": {
    "titlebar": "44px", "sidebar": "256px", "rail": "240px", "statusbar": "28px",
    "row": "30px", "control": "28px", "control-lg": "32px", "input": "32px",
    "icon": "16px", "icon-btn": "28px", "toolbar": "36px", "gutter": "48px",
    "doc-pad-inline": "56px", "dialog-md": "560px", "dialog-lg": "680px",
    "drawer": "420px", "palette": "600px"
  }
}
```

### 2.2 `packages/design-tokens/scripts/generate.mjs` 补丁

在 `const dark = []` 的 `semantic` 循环之后、`const css =` 之前插入：
- 校验 `RESERVED_UI_GROUPS = new Set(["shell", "callout", "swatch"])`，命中即抛错 `ui token group "<group>" is reserved for component-local vars`；
- 校验 `UI_NAME = /^[a-z][a-z0-9-]*$/`，不合法则抛错 `invalid ui token name: <name>`；
- 校验去重集合 `seenTokenNames = new Set(vars.map(([name]) => name))`，重复则抛错 `duplicate token name: <name>`；
- 支持字符串（推入 `vars`）与 `{ light, dark }`（分别推入 `vars` 与 `dark`），其他形态抛错 `ui token <name> must be a string or {light, dark}`。
- 完成后运行 `node packages/design-tokens/scripts/generate.mjs` 并确保 `--check` 零漂移。

---

## 3. 离线 SVG 图标系统

### 3.1 `packages/design-tokens/src/icons.ts`（新增）

- 零依赖、无 `xmlns`、无 URL、无颜色硬编码（满足 `check-offline` 与 `check-startup-imports`）。
- 导出 `IconDef = string | { d: string; fill: true }`、`iconPaths`、`IconName`、`iconMarkup(name, size = 16)`。
- 必须涵盖以下全部图标（含 F-016 外壳 + F-017 编辑器标题/块/表格 + F-018 弹窗所需，避免后续再改）：
  - 外壳：`sidebar-left`, `sidebar-right`, `search`, `plus`, `more`, `grip`, `chevron-right`, `chevron-down`, `chevron-left`, `close`, `check`, `doc`, `page-plus`, `history`, `transfer`, `import`, `export`, `outline`, `monitor`, `sun`, `moon`, `width`, `trash`, `pin`, `pin-off`, `edit`, `smile`, `move`
  - 同步与设备：`sync`, `server`, `cloud`, `shield`, `camera`, `laptop`, `key`, `clock`, `check-circle`, `alert`, `info`, `copy`, `restore`
  - 文本格式：`bold`, `italic`, `underline`, `strike`, `code`, `link`, `text-color`, `highlight`
  - 块类型：`text`, `heading-1`, `heading-2`, `heading-3`, `list-bullet`, `list-ordered`, `task`, `toggle`, `quote`, `callout`, `code-block`, `table`, `diagram`, `math`, `divider`, `image`, `attachment`
  - 表格与块操作：`row-above`, `row-below`, `col-left`, `col-right`, `row-delete`, `col-delete`, `merge`, `split`, `header-row`, `header-col`, `paint`, `arrow-up`, `arrow-down`, `wrap`
- 其中 `"outline"` 路径：`M3 4h10 M6 8h7 M6 12h7 M3 8h.01 M3 12h.01`；`"heading-1"` / `"heading-2"` / `"heading-3"` 遵循 16×16 1.5px stroke 规范。

### 3.2 `packages/ui/src/Icon.tsx`（新增）

- 通过相对路径 `../../design-tokens/src/icons` 导入 `iconPaths`, `type IconDef`, `type IconName`。
- 渲染 `<svg className={className ? "lyo-icon " + className : "lyo-icon"} viewBox="0 0 16 16" width={size} height={size} fill={filled ? "currentColor" : "none"} stroke={filled ? "none" : "currentColor"} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">`。
- **严禁在 SVG 内加 `<title>`**（会污染按钮 `textContent`）。
- 全部 6 处既有按钮（`packages/ui/src/index.tsx` 约 616 / 635 / 762 / 818 / 856 / 1515 行）的 `.lyo-icon` 类名全部迁移为 `.lyo-icon-btn`，并删除 `ui.css` 中旧的 `.lyo-icon` 按钮样式，确保 `.lyo-icon` 专指 SVG 元素。

---

## 4. 三栏 macOS 工作区外壳重构（`packages/ui`）

### 4.1 栅格骨架与 Legacy 桥接

- `ui.css` 顶部在 `.lyo-workspace` 上做 Legacy 桥接（`--lyo-color-primary/text/text_secondary/canvas/sidebar/border` 指向新 token）与 `@media (prefers-reduced-motion: reduce)` 动效归零；删除旧的 `--lyo-shell-edge/hover/panel/active/accent` 与暗色重映射。
- 三栏侧栏通高 Grid：
  - `grid-template-columns: var(--lyo-shell-left) minmax(0, 1fr) var(--lyo-shell-right)`
  - `grid-template-rows: var(--lyo-size-titlebar) minmax(0, 1fr) var(--lyo-size-statusbar)`
  - `grid-template-areas: "left top top" "left doc right" "left status status"`
  - `main.lyo-workspace` 新增 `data-left="open|closed"` 与 `data-right="open|closed"`；保留 `nav`/`aside` 的 `hidden={!left}` 等属性与 `Editor` prop 注入点。
  - 在 `main.lyo-workspace` 末尾新增 `<div className="lyo-layer" ref={layerRef} />` 作为所有浮层 Portal 宿主（严禁 Portal 到 `document.body`，保证暗色主题变量继承！）。

### 4.2 顶部标题栏（44px）

- 结构：
  - 左侧 `.lyo-brand`：`<button className="lyo-icon-btn" aria-label="切换页面导航" aria-expanded={left} aria-controls="lyo-left"><Icon name="sidebar-left" /></button>`
  - 中间 `nav.lyo-breadcrumbs[aria-label="面包屑"]`：祖先页按钮 + `<Icon name="chevron-right" size={12} />` + 当前页（`fg-primary` + `weight-medium`）。
  - 右侧 `.lyo-tools`：
    - 历史版本：`button.lyo-icon-btn`（`aria-label="历史版本"`、`data-tooltip="历史版本"`）内含 `<Icon name="history" />` + `<span className="lyo-sr-only">历史版本</span>`
    - 导入/导出：`button.lyo-icon-btn`（`aria-label="导入/导出"`、`data-tooltip="导入/导出"`）内含 `<Icon name="transfer" />` + `<span className="lyo-sr-only">导入/导出</span>`（保持 `textContent.trim() === "导入/导出"`！）
    - 主题分段控件（取代原生 `<select>`）：`<div className="lyo-segmented" role="radiogroup" aria-label="主题">` 下 3 个 `button[role="radio"]`（`aria-label="跟随系统" / "浅色" / "深色"`，对应 `monitor` / `sun` / `moon` 图标），支持 `aria-checked`、roving `tabindex`、`ArrowLeft` / `ArrowRight` / `Home` / `End` 切换并立即生效。
    - 全宽切换：`button.lyo-icon-btn`（`aria-pressed={width === "wide"}`、`aria-label={width === "wide" ? "标准宽度" : "全宽"}`、`data-tooltip=...`）内含 `<Icon name="width" />` + `.lyo-sr-only`；文档体容器沿用 `data-width={width}`（`standard | wide`）。
    - 1×16 hairline 竖分割线 `.lyo-divider-v`
    - 大纲与反链切换：`button.lyo-icon-btn`（`aria-label="切换大纲与反链"`、`aria-expanded={right}`、`aria-controls="lyo-right"`）内含 `<Icon name="sidebar-right" />`。
- `.lyo-document` `scrollTop > 0` 时（rAF 节流）在 `header.lyo-top` 上设置 `data-scrolled="true"` 才显示底部 `1px solid var(--lyo-border-hairline)`，静止时无线。

### 4.3 左侧导航栏（256px）与页面操作浮动 Popover

- 结构：
  - `.lyo-left__head`（44px 高度，显示 "Lyo" 字标）
  - `button.lyo-search-trigger`：`<Icon name="search" />` + `"搜索页面"` + `<kbd className="lyo-kbd">⌘ K</kbd>`（按钮触发器形态，非输入框风格）
  - `.lyo-left__scroll.lyo-scroll`：包含「置顶收藏」「最近访问」「全部页面（含右侧 22px `plus` 图标按钮 `aria-label="新建根页面"`）」三个分区。
  - **统一行网格**：三分区全部使用 `.lyo-tree-row`（`padding-inline-start: calc(var(--lyo-space-1) + var(--lyo-shell-depth, 0) * var(--lyo-space-5))`），置顶/最近访问及无子页项通过 `.lyo-disclosure-spacer` 占位 16px，使三分区图标列与标题列严格左对齐；展开箭头使用 `<Icon name="chevron-right" size={12} />` 并在 `[aria-expanded="true"]` 时旋转 90°；默认页面图标使用 `<Icon name="doc" />`（有自定义 emoji 时渲染在 16×16 盒内）；整行高亮 `surface-selected` + `accent-text`。
  - **Hover/Focus 操作按钮**：`.lyo-tree-row__actions` 默认 `display: none`，仅在 `:is(:hover, :focus-within)` 或 `[data-menu-open="true"]` 时 `display: flex`，包含 22px `+`（`aria-label="在 ${title} 下新建子页面"`）与 `⋯`（`aria-label="${title} 的页面操作"`、`aria-haspopup="menu"`、`aria-expanded`）。
  - **浮动页面操作 Popover（修复行内展开抖动）**：
    - 直接渲染在 `main.lyo-workspace` 末尾的 `<div className="lyo-layer">` 容器内（**不引入 `react-dom` / `createPortal`**，保持 `@lyo/ui` 纯 React 零新增依赖且完全兼容 `tests/app-shell.test.ts` 的 Vite SSR 单测打包），根节点带 `.lyo-popover.lyo-page-actions` 类名并位于 `.lyo-workspace` 子树内以继承暗色主题变量。
    - 不再在树列表 DOM 流中展开，展开时对下方行 0px 推挤；点击触发按钮计算 `getBoundingClientRect()` 定位在按钮下方 4px（空间不足翻转上方，视口左右钳制 8px）。
    - **视图 A**（`role="menu" aria-label="页面操作"`）：7 项（新建子页面 / 重命名 / 置顶收藏或取消置顶 / 更换图标… / 移动到… / 分隔线 / 移入回收站 `data-tone="danger"`），全部保持现有中文文本；支持 ↑/↓ 循环、Home/End、Enter/Space、`Esc` 关闭并归还焦点给 `⋯` 按钮、外部 `pointerdown` 关闭。
    - **视图 B**（更换图标子视图，`role="dialog" aria-label="更换图标"`）：返回按钮 + `input[aria-label="页面图标"]` +「保存图标」主按钮。
    - **视图 C**（移动页面子视图，`role="dialog" aria-label="移动页面"`）：返回按钮 + `select.lyo-select[aria-label="移动到"]`（保留原 `onChange` 行为）。
  - **底部固定回收站**：`.lyo-left__foot` 固定在侧栏底部，复用树行样式，含 `<Icon name="trash" />` + `"回收站"` + `.lyo-badge`（数量 > 0 时显示）+ `.lyo-sr-only` ` (${trashCount})`。

### 4.4 底部状态栏（28px）、右侧大纲反链栏（240px）与响应式

- **状态栏 (`footer.lyo-status`)**：28px 高、`surface-sidebar` 底、顶部 hairline；左侧 `button.lyo-sync-pill[data-state="synced|pending|offline|error"]`（6×6 状态点 + 原 `syncLabel` 文案，`pending` 态 `lyo-pulse` 动效，reduced-motion 下停止）；中间 `.lyo-health` 显示 VPS / Koofr 健康点（读 `vps_healthy` / `koofr_healthy`）及 sr-only 状态文本；右侧 `.lyo-status__times`（`margin-inline-start: auto; font-variant-numeric: tabular-nums`）保持“同步 / 快照 / 备份”文案。`<580px` 仅保留同步胶囊。
- **右侧栏 (`aside#lyo-right.lyo-right.lyo-scroll`)**：240px 宽、`surface-canvas` 底、左侧 hairline；飞书细轨道大纲（`.lyo-outline::before` 2px hairline 轨道 + `[aria-current="location"]::before` 2px `accent` 激活条），缩进层级归一 `depth = Math.min(item.level - minLevel, 2)`，支持点击跳转与 `IntersectionObserver`（带 `typeof` 守卫）scroll-spy；反链卡片 `.lyo-backlink` 含 `doc` 图标与两行截断摘要，空态保留“暂无页面链接到这里。”。
- **响应式断点**：
  - `>= 1280px`：左 256 / 右 240 停靠；
  - `900–1279px`：右栏展开时为固定定位浮层卡片（`surface-elevated` + `shadow-lg` + `radius-xl`，点击外部或 Esc 关闭）；
  - `< 900px`：侧栏展开时为左侧滑出抽屉 + `.lyo-mobile-scrim`（`aria-label="关闭侧栏"`），打开时聚焦搜索触发器，Esc 关闭并归还焦点给切换按钮。
- **基础控件与细滚动条 (`ui.css`)**：
  - 完整定义 `.lyo-btn`（primary/secondary/ghost/danger/danger-ghost）、`.lyo-icon-btn`、`.lyo-input`/`.lyo-select`/`.lyo-field`、`.lyo-kbd`、`.lyo-popover`/`.lyo-menu-item`/`.lyo-menu-separator`、纯 CSS `[data-tooltip]`（带 `content: attr(data-tooltip) / ""` 静音替代文本）、`.lyo-scroll` 细滚动条与全套 `@keyframes` + `prefers-reduced-motion` 降级规则。
  - 确保现有弹窗样式在 F-018 到来前仍干净可用（不破坏可读性或按钮交互）。

---

## 5. 工程红线与 `check-tokens` 避坑细则

1. **`packages/ui/**`、`packages/editor/**`、`apps/*/src/**` 中严禁出现**：
   - 任何 `#hex`（含注释和 3–8 位十六进制锚点！）；
   - 任何 `rgb(` / `rgba(` / `hsl(` / `hsla(`（可用 `color-mix(in srgb, var(--lyo-*) X%, transparent)`）；
   - 任何 `font-size: Npx`（必须用 `var(--lyo-type-*)`）；
   - 任何裸数字 `line-height: 1` / `1.5`（必须用 `var(--lyo-leading-*)` 或 `line-height: normal`）；
   - **任何 `font-family:` 属性**（哪怕值为 `var(...)` 也会被 `check-tokens` 拦下！必须统一用 `font: var(--lyo-weight-*) var(--lyo-type-*)/var(--lyo-leading-*) var(--lyo-font-ui)` 简写或 `font: inherit`）。
2. **`check-offline`**：全仓（含 `icons.ts` 与注释）严禁出现未在白名单内的 `https?://` URL，严禁 `xmlns="http://www.w3.org/2000/svg"` 或 `createElementNS("http://...")` 或 data-URI SVG。
3. **Biome 与 TypeScript**：所有 SVG 必须带 `aria-hidden="true"` 且无 `<title>`；`exactOptionalPropertyTypes` 与 `noUncheckedIndexedAccess` 严格通过。
4. **保持既有测试契约**：
   - 顶栏“导入/导出”按钮 `textContent.trim() === "导入/导出"`；
   - 外壳保留 `Editor` prop 与 `[data-page]` 渲染契约；
   - 现有 `tests/app-shell.test.ts` 与 `tests/harness.test.ts` 全部通过且不弱化任何断言。

---

## 6. 验收标准（Acceptance Criteria）

- **AC-016-01**: `packages/design-tokens/tokens.json` 新增 `ui` 组并通过 `generate.mjs` 生成到 `tokens.{css,ts,typ}` 三份产物，浅/暗双主题齐全；`generate.mjs` 拒绝重名键、保留组名（`shell`/`callout`/`swatch`）与非法值；`node packages/design-tokens/scripts/generate.mjs --check` 零漂移。
- **AC-016-02**: 顶栏、侧栏、面包屑、弹窗关闭按钮等处全部粗糙 Unicode 伪图标（`☰ ◫ ＋ ⋯ ▤ ×`）替换为 16px / 1.5px stroke 离线 SVG `<Icon />`；每个 `svg.lyo-icon` 具备 `aria-hidden="true"` 且不含 `<title>`；所有既有按钮可访问名称与精确文本契约不变。
- **AC-016-03**: 三栏外壳尺寸全部来自设计 Token（顶栏 44px、侧栏 256px、右栏 240px、状态栏 28px），支持 `<1280px` 右栏浮层卡片与 `<900px` 侧栏抽屉（含遮罩、Esc 关闭与焦点归还）。
- **AC-016-04**: 侧栏树行三分区遵循统一行网格与缩进公式，图标列与标题列对齐；`+` 与 `⋯` 仅在 hover/focus/菜单打开时显示；`⋯` 页面操作菜单以浮动 `.lyo-popover` 渲染在 `.lyo-workspace` 内 `.lyo-layer` 中（不推挤下方列表），支持键盘导航、`Esc` 归还焦点及全部既有页面操作（新建子页、重命名、置顶、更换图标、移动、移入回收站）。
- **AC-016-05**: 顶部主题控件采用 `[role="radiogroup"][aria-label="主题"]` 三态分段控件取代原生 `<select>`，点击与键盘方向键均可切换系统/浅色/深色并正确更新 `main.lyo-workspace[data-theme]`。
- **AC-016-06**: 28px 底部状态栏以同步健康胶囊呈现 `synced/pending/offline/error` 状态与 VPS/Koofr 健康指示点，并完整保留同步/快照/备份时间文案。
- **AC-016-07**: 全局主滚动区域应用 `.lyo-scroll` 极细滚动条，且在 `prefers-reduced-motion: reduce` 下归零动效时长并停止脉冲动画。
- **AC-016-08**: `.lyo-icon` 按钮类名已全部迁移为 `.lyo-icon-btn`，`apps/lyo-app/vite.config.ts` 已配置 `loro-crdt` `optimizeDeps`，且 `just verify`（含 `check-tokens` / `check-offline` / `check-startup-imports` / `biome` / `tsc` / 全量单测 / 前端构建）全绿通过。
