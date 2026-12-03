# Spec 022: 原生质感与输入精修（品牌对齐、即时 Markdown、折叠块、菜单可用、原生右键）（Phase D）

- **Feature**: `F-022`
- **阶段**: P3（实机精修 Phase D）
- **状态**: 已完成

## 1. 背景与目标

用户实机反馈（2026-12-04）：

1. 左上角品牌图标与红绿灯不在同一水平线，图标比红绿灯低约 12px。
2. 图标的白色「纸张」形状要去掉，改成蓝色圆角方块上居中一个白色「L」。
3. `> ` 引用语法不生效，只能从菜单插入。
4. Markdown 不是输完立即渲染：中文输入法下要等下一次中文上屏才解析，英文输入完全不触发。
5. 折叠块（details）选不中也用不了：出现原生的「▼ Details」和孤立的「▼」。
6. 左侧页面「⋯」菜单和右上角「更多操作」菜单点击后不出现。
7. 各区域右键弹出 WebView 原生菜单（Reload、英文 Paste 等），像网页而不是原生 App。

目标：上述 7 项全部修复，并补上能在 JSDOM 里稳定复现的回归测试。

## 2. 已定位的根因（主控诊断）

- **Markdown 规则**：`packages/editor/src/inputRules.ts` 只挂在 `handleTextInput` 上。WKWebView 中，大量普通键入走 `beforeinput` 加 DOMObserver 的 `readDOMChange` 路径，不调用 `handleTextInput`，所以英文从不触发。IME 只有 `compositionend` 加 `setTimeout` 兜底，所以中文要等下一次上屏才解析。引用规则 `/^> $/` 也不接受中文输入法下的全角 `》`/`＞`。
- **折叠块**：`schema.ts` 的 `toggle` 节点 `toDOM` 输出没有 `<summary>` 的 `<details>`，编辑器里也没有 NodeView。WebKit 因此自动渲染原生的「▼ Details」disclosure，ProseMirror 无法感知或控制它；`summary` 属性也无处编辑。`editor.css` 还有一个 `details::before` 伪元素，于是出现孤立的「▼」。
- **菜单不出现**：在 JSDOM 测试中能打开，所以是真机 WebKit 特有的问题。主控未能定位，需要执行方在真实 WebKit 中复现后找出根因。可疑点：
  - Overlay 标题栏的 `data-tauri-drag-region`（`header.lyo-top` 和 `.lyo-top__drag`）吞掉了 mousedown；
  - `WorkspaceMenu` 的 `pointerdown` 外部关闭逻辑，在打开它的那次点击中就立即触发了关闭；
  - `.lyo-layer` 或祖先元素的 `transform`/`contain`/`backdrop-filter` 让 `position: fixed` 的弹层定位到可视区外；
  - `focusModality` 抢焦点。
- **品牌对齐**：`tauri.conf.json` 的 `trafficLightPosition` 是 `{x:16, y:20}`，但 `.lyo-left__head` 的高度和内边距是另一套独立数值，两者没有共同来源。
- **右键**：全局没有拦截 `contextmenu`，也没有原生菜单能力。

## 3. 范围与文件边界

- **允许改动**：
  - `packages/editor/src/{inputRules.ts,LyoEditor.tsx,keymap.ts,slashMenu.ts,editor.css}`，可新增 `packages/editor/src/toggleView.ts`
  - `packages/editor/src/schema.ts`：只允许修改 `toggle.toDOM`/`parseDOM` 的 DOM 形态，**禁止**修改节点名、attrs 或 content 表达式（不改 `doc-schema` 语义，不需要 ADR）
  - `packages/ui/src/{index.tsx,BrandMark.tsx,ui.css,focusModality.ts}`，可新增 `packages/ui/src/contextMenu.ts(x)`
  - `packages/host-bridge/src/{index.ts,memory.ts}`
  - `apps/lyo-app/src/main.tsx` 及 `apps/lyo-app/src/` 下新增的原生菜单适配文件
  - `apps/lyo-app/src-tauri/{tauri.conf.json,capabilities/*.json,src/lib.rs}`
  - `apps/lyo-app/src-tauri/icons/source/lyo-icon.svg` 和生成的 `icons/*.png`（运行 `node scripts/gen-app-icon.mjs` 生成）
  - `packages/design-tokens` 的 token 源文件及其生成物（必须用 `just gen-tokens` 生成，不得手改）
  - `tests/{editor.test.ts,app-shell.test.ts,ui-foundation.test.ts}`
- **禁止**：
  - 改 `crates/lyo-core`、sync、存储格式、`doc-schema` 语义；
  - 新增 npm 运行时依赖（`@tauri-apps/api` 已在 `apps/lyo-app` 中，可直接使用其 `menu` 模块）；
  - 在 `packages/editor` 或 `packages/ui` 中 import `@tauri-apps/*`；
  - 硬编码颜色、字号、行高或字体族。

## 4. 设计规格（主控定稿）

1. **品牌对齐**
   - 新增 token（如 `--lyo-size-traffic-light-center`），作为红绿灯中心线的唯一来源。
   - `.lyo-left__head` 的高度和内边距由该 token 推导，使 `BrandMark` 的垂直中心与红绿灯中心重合（误差 ≤ 1px）。
   - 水平方向放在红绿灯右侧，保留 `--lyo-space-3` 的间距；或者在红绿灯下方独立一行并左对齐红绿灯的 x 坐标。由执行方实测选择，但必须对齐网格。
   - `tauri.conf.json` 的 `trafficLightPosition` 与该 token 在注释或测试中互相锁定。
2. **图标**
   - `lyo-icon.svg` 去掉纸张、折角及其阴影，保留蓝色渐变圆角方块。
   - 中间放一个居中的白色几何无衬线「L」：竖笔和横笔等宽、端点圆角，光学居中（视觉重心略偏左上补偿）。
   - `BrandMark.tsx` 改为同一造型的 20px 版本（填充颜色只用 token）。
   - 重新生成 `icon.png`、`128x128.png`、`32x32.png`。
3. **即时 Markdown**
   - 保留 `handleTextInput` 快速路径，另加一个插件视图兜底：`view.update` 时，如果本次状态变化来自本地文本输入（排除 Loro 远端或导入事务、undo/redo、粘贴），并且 `!view.composing`，就检查光标前文本是否命中块规则或行内规则，命中则立即派发转换。
   - IME 在 `compositionend` 后同步（或微任务内）检查一次，不再依赖下一次上屏。
   - 块规则额外接受全角 `》`、`＞`（转为引用），以及中文输入法下常见的全角空格 `　` 作为触发空格。
   - 每次转换只触发一次，不能重复。转换后立即按 Backspace 恢复为字面文本（若已有该行为则保持）。
   - 代码块内不触发任何规则。
4. **折叠块**（wolai/飞书风格）
   - 新增 `toggleView` NodeView，外层用 `div[data-type=toggle]`，不再用原生 `details`。
   - 头部包含：
     - `contenteditable=false` 的 chevron 按钮，点击切换 `open` 属性（走事务，可撤销）；
     - 可编辑的摘要输入框，值为 `summary` 属性，占位文字「折叠标题」。在摘要内按 Enter，展开并把光标移到正文首段；在空正文首段按 Backspace 回到摘要。
   - 正文是 `contentDOM`，`open=false` 时隐藏。
   - 整块可被块手柄选中（NodeSelection），删除、复制、拖拽可用。
   - `toDOM` 和 `parseDOM` 保持与旧数据兼容：仍然能解析 `details[data-type=toggle]`，并新增解析 `div[data-type=toggle]`。导出 HTML 用 `details` 加 `summary` 输出摘要文本。
   - 删除原生 `details::before` 等残留样式。
   - 斜杠菜单「折叠块」插入后，光标落在摘要处。
5. **菜单可用**
   - 在真实 WebKit 中复现并修复根因，同时修复左侧页面行「⋯」、右上角「更多操作」和面包屑省略菜单。
   - 要求：点击打开；位置贴着锚点并在视口内翻转；点击外部、Esc 或再次点击锚点时关闭。
   - 拖拽区域不得覆盖任何可交互控件。
6. **原生右键**
   - `LyoHostBridge` 新增：`showContextMenu(items: ContextMenuItem[], at: {x:number;y:number}) => Promise<string | null>`。
     - `ContextMenuItem` 支持：`id`、`label`、`accelerator?`、`enabled?`、`checked?`、`separator`、`submenu?: ContextMenuItem[]`。
   - Tauri 实现放在 `apps/lyo-app`：用 `@tauri-apps/api/menu` 的 `Menu.new` 加 `popup` 弹出真正的 NSMenu，并在 capabilities 中只增加所需的最小 `core:menu:*` 权限。
   - `InMemoryHostBridge` 用 token 样式的 DOM 菜单兜底，供测试和网页调试使用。
   - 全局拦截 `contextmenu`，任何区域都不再出现 WebView 默认菜单，按上下文提供中文菜单：
     - **编辑器正文**：剪切、复制、粘贴、全选；有选区时加「加粗、行内代码、链接」；再加「转换为 ▸」（正文、标题 1–3、列表、待办、引用、代码块）、「复制块链接」（如已有该能力）和「删除块」。
     - **侧栏页面行**：与「⋯」菜单相同的条目（新建子页面、重命名、置顶/取消置顶、移动到…、复制链接、删除等）。
     - **原生输入框**（标题、搜索、摘要）：剪切、复制、粘贴、全选。
     - **空白区域**：不弹任何菜单。
   - 剪切、复制、粘贴走编辑器现有剪贴板路径（`document.execCommand` 或现有 clipboard 处理），保证格式与 ⌘C/⌘V 一致。
7. **发布版安全**：release 构建中 Reload 和检查元素在任何入口都不可达。

## 5. 验收标准（AC）

- **AC-022-01** 品牌图标与红绿灯垂直中心对齐（由共享 token 推导，测试锁定 token 与 `trafficLightPosition` 的关系）；`BrandMark` 只有白色「L」，没有纸张形状。
- **AC-022-02** `lyo-icon.svg` 只含渐变圆角方块和居中的白色 L，三档 PNG 已重新生成且尺寸校验通过。
- **AC-022-03** `> `、`》 `、`＞ `（含全角空格）在段落开头立即转为引用；其他块规则同样接受全角空格触发。
- **AC-022-04** 块规则和行内规则在两条路径上都立即生效：不经过 `handleTextInput` 的 DOM 变更或事务路径（模拟 WKWebView 英文键入），以及 `compositionend` 路径（同步或微任务内，不依赖下一次输入）。代码块内不触发；转换后按 Backspace 可恢复字面文本。
- **AC-022-05** 折叠块使用 NodeView：没有原生「Details」和孤立的 ▼；chevron 切换 `open` 且可撤销；摘要可编辑并写回 `summary`；可被 NodeSelection 选中、删除；斜杠插入后光标在摘要处；旧的 `details[data-type=toggle]` 内容可解析。
- **AC-022-06** 侧栏页面行「⋯」和右上角「更多操作」菜单可以打开，点击外部或 Esc 关闭，再次点击锚点也关闭；附上真实 WebKit 复现的根因说明，以及能卡住该根因的回归测试。
- **AC-022-07** 全局拦截默认右键菜单；编辑器、页面行、输入框通过 `showContextMenu` 弹出对应的中文条目，空白区域不弹；`InMemoryHostBridge` 的 DOM 兜底菜单可用并有测试；Tauri 端用 `Menu.popup`，只申请最小权限。
- **AC-022-08** release 构建中不可通过右键或快捷键触发 Reload 和检查元素。

## 6. 门禁

`just check`、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-022`、`node scripts/gen-app-icon.mjs`，以及主控执行的 `just release mac` 实机冒烟。
