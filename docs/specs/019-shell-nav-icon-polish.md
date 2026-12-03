# Spec 019: 原生桌面外壳、导航重构、焦点环治理与品牌应用图标（Phase A）

- **Feature**: `F-019`
- **阶段**: P3（Opus 5.5 实机精修 Phase A）
- **状态**: 已完成

## 1. 背景与目标

基于 macOS 实机 `Lyo.app` 反馈与 Claude Opus 5.5 美学定稿，彻底解决桌面外壳的网页感与导航杂乱问题：消除鼠标点击与弹窗打开时到处乱闪的蓝色焦点框、消除侧栏树 Hover 双层重叠底色、去掉残废「更换图标」与多余「知识库」文案、重构侧栏「主页 + 置顶 + 我的页面」消除与最近访问的内容重复、上线 macOS Sequoia 原生 Overlay 标题栏与高清几何品牌 App 图标、精简顶栏与状态栏并优化滚动条与排版阶梯。

## 2. 范围与文件边界

- **允许改动**：
  - `package.json`、`pnpm-lock.yaml`（devDependency `@resvg/resvg-js`）
  - `packages/design-tokens/tokens.json`、`packages/design-tokens/src/icons.ts`、`packages/design-tokens/src/generated/*`
  - `packages/ui/src/{index.tsx,ui.css,Icon.tsx,focusModality.ts,HomeView.tsx,BrandMark.tsx}`
  - `apps/lyo-app/src-tauri/{tauri.conf.json,capabilities/main.json,icons/**}`
  - `scripts/gen-app-icon.mjs`
  - `tests/{ui-foundation.test.ts,app-shell.test.ts}`
- **不在本阶段范围**：编辑器浮层定位/块菜单/代码块高亮/图表块（`F-020`）、附件全栈（`F-021`）。

## 3. 核心设计规格（经 Opus 5.5 定稿）

1. **Design Tokens 与图标扩展**：
   - `tokens.json` `ui` 组新增 `brand.from` (`#6A85FF`)、`brand.to` (`#3A4FE0`)；`size` 补充 `menu: 220px`、`menu-wide: 248px`、`menu-max-h: 360px`、`doc-tail: 240px`、`titlebar-inset: 80px`；运行 `just gen-tokens` 生成三端产物。
   - `packages/design-tokens/src/icons.ts` 补齐 16px 统一线性图标（`home`、`clock`、`star`、`convert`、`palette`、`link`、`duplicate`、`arrow-up`、`arrow-down`、`wrap`、`paperclip`、`open-external`、`download`、`replace`、`eye`、`columns`、`code`、`finder` 等）。
2. **输入模态与焦点环治理（`packages/ui/src/focusModality.ts` + `ui.css`）**：
   - 捕获阶段监听 `pointerdown` → `document.documentElement.dataset.focusModality = "pointer"`；捕获阶段监听不带 Meta/Ctrl 的 `Tab`/方向键/`Home`/`End`/`PageUp`/`PageDown` → `"keyboard"`；初始值 `"pointer"`。
   - `.lyo-workspace :focus { outline: none; }`；仅 `[data-focus-modality="keyboard"] .lyo-workspace :focus-visible` 显示 `2px solid var(--lyo-accent-ring)`；`.lyo-title`、`.ProseMirror`、`[contenteditable]`、`textarea`、`[role="dialog"]`、`[role="tabpanel"]` 永久不画焦点外框；移除 `.lyo-tree-row:focus-within` 残影，改为仅键盘模态可见；弹窗 Tab 选中仅用文字主色 + `box-shadow: inset 0 -2px 0 var(--lyo-accent)`。
   - 全局原生手感：所有 chrome 控件 `cursor: default; user-select: none; -webkit-user-drag: none; -webkit-tap-highlight-color: transparent;`；正文与输入框保留 `cursor: text`。
3. **移除「更换图标」与全局去除「知识库」措辞**：
   - 从树菜单彻底移除「更换图标…」按钮、`menuView === "icon"` 状态及表单（保留底层 `set_page_icon` IPC 兼容历史页面展示）。
   - 树菜单精简顺序：`新建子页面 / 置顶·取消置顶 / 重命名 / 移动到… ─ 移入回收站（危险）`。
   - 面包屑移除假根「知识库」，仅展示真实页面路径 `祖先 › … › 当前页`（超过 3 层中间折叠为 `…` 弹出隐藏祖先菜单；当前页不可点击 `aria-current="page"`；主页显示「主页」）。全局清理「知识库根目录」→「顶层（我的页面）」、「你的知识库」→「开始写作」、「正在打开知识库…」→「正在打开…」。
4. **侧栏重构 + 飞书风格「主页」视图（`HomeView.tsx`）**：
   - 左侧栏不再内联重复展示「最近访问」列表；搜索框下方放单行「主页」导航入口，下方仅展示「置顶」（有置顶页才渲染）和「我的页面」树，底部「回收站」。
   - 树行 Hover 仅单层底色（收窄全局按钮 hover 或强制 `.lyo-tree-row .lyo-nav-label:hover { background: transparent }`）；叶子节点箭头槽显示 4px `fg-disabled` 圆点对齐图标；未命名页面在侧栏使用 `fg-tertiary` 区分；行尾 `20×20` 操作按钮平时 `display: none`，行悬停/菜单打开/键盘聚焦显现并自身 hover 用 `surface-active`。
   - 点击「主页」右侧主区展示 `HomeView`（最大宽 960px）：2 张 64px 快捷卡片（`新建页面 ⌘N`、`导入 Markdown`）+ `最近访问 | 置顶` Tab + 无行分割线 Linear/飞书风格列表（`标题 | 位置 200px | 最近访问 120px | ⋯ 32px`，相对时间格式，窄屏 `<720px` 隐藏位置列）。启动时有上次页面则恢复上次页面，空库则进主页。
5. **macOS Overlay 标题栏、精简顶栏/状态栏、排版与滚动条**：
   - `tauri.conf.json` 增加 `"titleBarStyle": "Overlay"`, `"hiddenTitle": true`（若支持 `trafficLightPosition` 设 `{x: 16, y: 20}`）；`capabilities/main.json` 新增 `"core:window:allow-start-dragging"`；侧栏顶部与顶栏空白加 `data-tauri-drag-region`，侧栏折叠时主顶栏左侧预留 `--lyo-size-titlebar-inset`（80px）避让红绿灯。
   - 右上工具栏精简为 `[历史版本] [切换大纲与反链] [更多操作 ⋯]`，将「外观 ›（跟随系统/浅色/深色）」「全宽页面」「导入与导出…」收进 `⋯` 菜单（同时保持可访问性与键盘导航）。
   - 底部状态栏去噪：未配置同步目标时显示 `● 仅本地保存`（`offline` 色），配置后才显示 `● N 项待同步` / `● 已同步` / `● 同步失败`；右侧仅展示最近一条有意义的同步/备份事件，无记录时留空不再重复 3 个「尚无记录」。
   - 文档标题升级为 `type-32 / leading-32` bold，右栏空状态改为 `type-13 fg-tertiary`，滚动条改为 6px 悬浮自动隐藏风格。
6. **原生 macOS App 图标与侧栏品牌徽标**：
   - 母版 `apps/lyo-app/src-tauri/icons/source/lyo-icon.svg`（靛蓝渐变 Squircle + 白色折角纸 + 靛蓝粗 `L`），`scripts/gen-app-icon.mjs` 生成高清 `icon.png` (1024px)、`128x128.png`、`32x32.png`。
   - `BrandMark.tsx` 20×20 内联品牌 SVG 置于侧栏左上 `Lyo` 旁（使用 `--lyo-brand-from` / `--lyo-brand-to`）。

## 4. 验收标准（AC）

| AC | 描述 | 验证方式 |
|---|---|---|
| `AC-019-01` | 新增 `brand` / `size` tokens 生成零漂移、无硬编码颜色/字号，`scripts/gen-app-icon.mjs` 与母版 SVG 生成合法 1024/128/32 PNG，侧栏渲染 `BrandMark` | unit + check |
| `AC-019-02` | `focusModality` 在鼠标点击与弹窗初始聚焦下不触发焦点环，键盘 Tab/方向键切换为 `keyboard` 模态显示焦点环；文档标题与弹窗 Tab 无突兀蓝框 | unit (JSDOM) |
| `AC-019-03` | 彻底移除「更换图标…」入口与 `menuView === "icon"`；树行 Hover 仅单层底色且叶子节点带圆点占位对齐 | unit (JSDOM) |
| `AC-019-04` | 面包屑去除「知识库」假根，支持 >3 层折叠菜单与主页视图显示；UI 全局移除「知识库」措辞 | unit (JSDOM) |
| `AC-019-05` | 侧栏移除重复的「最近访问」内联列表，改为「主页」入口 + 右侧 `HomeView`（快捷卡片 + 最近访问/置顶 Tab 列表），无置顶页时不渲染置顶分组 | unit (JSDOM) |
| `AC-019-06` | Overlay 标题栏配置与窗口拖动权限就绪，顶栏精简为 `[历史][右栏][⋯]`（含外观/全宽/导入导出菜单），状态栏未配同步时显示「仅本地保存」且无重复「尚无记录」 | unit (JSDOM) |
