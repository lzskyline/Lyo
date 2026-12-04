# Spec 034: 丝滑过渡与列表缩进/子块手柄打磨（Phase E）

- **Feature**: `F-034`
- **阶段**: P3（主控诊断与设计 / GPT-6.2 Sol 实施）
- **状态**: ready
- **依赖**: F-031（复用其按纵坐标定块的命中逻辑）、F-017（左槽手柄与块菜单）

## 1. 背景与根因（主控已复现）

用户 2026-12-04 在正式包中反馈两点：

1. **缺少平滑过渡**，整体不如 wolai 精致、丝滑。具体表现为「滚动笔记的时候」和「鼠标在各行之间切换左侧图标的时候」，没有「过渡移动过去」的效果。
2. **列表缩进不美观、范围太大**，且**子列表左侧缺失块选择的图标和能力**。参考 wolai（见用户图二）：父项 `•`，子项有自己的 `⋮⋮` 手柄、`◦` 空心圆标记，左侧还有一条竖向引导线。

### 1.1 手柄跳变（无过渡）

`packages/editor/src/LyoEditor.tsx`：

- 手柄容器 `.lyo-gutter`（第 2688 行附近）用 **inline style 的 `insetBlockStart` / `insetInlineStart`** 直接定位，值来自 `hoverHandle` state。
- `setHoverHandle`（第 2401 行附近）每次 `pointermove` 命中新块就写入新坐标。React 直接改 `top`/`left`，**没有任何 CSS transition**，所以手柄是瞬移的。
- 手柄的显示/隐藏是**条件渲染**（`handlePosition && (...)`，第 2687 行），出现和消失都是硬切，没有淡入淡出。
- `.lyo-gutter`（`editor.css` 第 794 行）只有 `position: absolute; z-index; display: inline-flex; inline-size`，**没有 `transition`、没有 `opacity` 状态、没有 `will-change`**。

### 1.2 滚动时手柄不跟随

- 命中逻辑挂在 `document` 的 `pointermove`（第 2410 行）。**滚动不产生 `pointermove`**，所以滚动期间 `hoverHandle` 保持旧坐标，手柄会相对内容漂移、滞后，停下后又要等下一次鼠标移动才纠正，观感上是「卡住再跳一下」。
- 对比：`floating.ts` 的 `watchFloating`（第 248 行）已经监听 `scroll`（capture）+ rAF，浮层能跟随。手柄没有复用这套机制。

### 1.3 列表缩进过大

`packages/editor/src/editor.css` 第 90 行：

```css
.lyo-editor .ProseMirror :is(ul, ol) {
  margin: 0 0 var(--lyo-paragraph-gap);
  padding-inline-start: var(--lyo-space-6);   /* 24px */
}
.lyo-editor .ProseMirror li { margin-block: var(--lyo-space-1); }
```

- 每层 `24px`，加上 `li` 的 `margin-block` 与默认 `list-style-position: outside` 的标记占位，嵌套两层的视觉缩进接近 50px（用户图一实测）。
- 没有任何**竖向引导线**，层级关系只能靠缩进宽度辨认。
- 标记样式不随层级变化：所有层级都是实心 `disc`。

### 1.4 子列表没有块手柄与块能力

- `LyoEditor.tsx` 的命中逻辑只遍历**顶层块**：`doc.forEach((_node, offset) => blockOffsets.push(offset))`（第 2381 行），`blockIndexAtY` 只在这组顶层偏移里二分。
- 因此鼠标悬停在**子列表项**上时，手柄仍然显示在**父列表项**（顶层块）上，子项没有任何自己的手柄，也无法被块选中。
- `blockActions.ts` 的全部动作（`convertBlockTransaction` / `moveBlockTransaction` / `duplicateBlockTransaction` / `deleteBlockTransaction` / `setBlockSemanticColorTransaction` / `copyBlockLink`）签名都是 `(state, index)`，且内部用 `state.doc.child(index)` + `blockOffset(state, index)`，**只支持顶层索引**。
- `LyoEditor.tsx` 的 `blockIndex`（第 1875 行）、`insertGutterBlock`（第 2164 行）、`blockDom`（第 1887 行）、右键菜单的 `index`（第 1307 行）同样只认顶层。

### 1.5 wolai 逆向参考（主控 REA）

主控解包 `/Applications/wolai.app/Contents/Resources/app.asar` 与 Service Worker 缓存，提取到 `editor-page.2b6c8d56.css` 与 `commons_58283a33aee8.4803d37f.css`，关键结论：

- **块手柄是「每块一个」而不是「全局一个」**：`.Evd0S{position:relative;margin-left:-26px;padding-left:26px}`，手柄 `.Evd0S ._1_AkS{width:24px;height:24px;opacity:0;position:absolute;left:0;top:10px}`，`.Evd0S:hover ._1_AkS{opacity:1}`。因为手柄挂在**每个块自己的盒子上**，嵌套层级的块天然就有自己的手柄，且定位不依赖全局坐标计算。
- **过渡时长**：wolai 侧栏/浮层普遍用 `transition: opacity .2s ease-in-out`、`transition: transform .1s ease-in-out`、`transition: all 160ms cubic-bezier(0.4,0,0.2,1)`。本项目已有 `--lyo-duration-fast/base/slow` 与 `--lyo-ease-standard/out/in`，**必须用 token，不得硬编码**。
- **列表标记**：wolai 父项实心 `•`、子项空心 `◦`，子项左侧有竖向引导线。

> 注：wolai 的「每块一个手柄」方案需要 ProseMirror 为每个块插入额外 DOM，会影响 contentDOM 与输入法。本 spec 采用**全局单手柄 + 支持嵌套目标**的方案（见 §3.3），视觉与能力对齐 wolai，实现风险更低。

## 2. 非目标

- 不改 `doc-schema`、Rust、IPC、同步协议。
- 不改块菜单的**条目集合**与既有语义（转换/颜色/复制块链接/创建副本/上移/下移/删除），只扩展其**作用目标**到嵌套列表项。
- 不改 F-031 已验收的「按纵坐标定块、宽限期回退、菜单打开时冻结」语义；本 spec 是在其之上叠加过渡与嵌套目标。
- 不改表格、代码块、图表、附件、图片块的现有手柄行为。
- 不做拖拽排序（`draggable` 仍只对 `toggle` 生效）。
- 不改列表的 Enter/Backspace/Tab 键位矩阵（F-024 已验收）。

## 3. 设计

### 3.1 手柄平滑移动与淡入淡出

- **常驻挂载**：手柄容器在 `!readOnly` 时**始终渲染**，不再用 `handlePosition &&` 条件渲染。显示/隐藏通过 `data-visible="true|false"` 属性切换。
- **transform 定位**：不再写 `insetBlockStart` / `insetInlineStart`。改为 `transform: translate3d(<x>px, <y>px, 0)`，`x`/`y` 为相对 shell 的坐标（沿用 `blockHandle.ts` 中 `gutterPosition` 的计算结果，只是不再减去 `shellRect.left/top` 之外的额外偏移）。
  - 初次挂载时**不加 transition**（用 `data-ready` 标记，在第一次定位完成后的下一帧再启用），避免从 `(0,0)` 飞入。
- **过渡**：`transition: transform var(--lyo-duration-base) var(--lyo-ease-out), opacity var(--lyo-duration-fast) var(--lyo-ease-standard)`。`will-change: transform, opacity`。
- **隐藏态**：`opacity: 0; pointer-events: none`。可见态 `opacity: 1`。
- **距离过远不动画**：目标位移超过一个阈值（建议 shell 高度的一半）时，本次切换关闭 transition（避免长距离飞行），下一帧恢复。
- **reduced-motion**：`@media (prefers-reduced-motion: reduce)` 下 `transition: none`。
- **菜单打开时**：位置与可见性冻结，行为与 F-031 一致。
- **只读 / 组合输入 / 斜杠菜单打开时**：隐藏（`data-visible="false"`），与现状一致。

### 3.2 滚动跟随

- 命中逻辑除了 `pointermove`，还要监听**滚动**（`window` 的 `scroll`，capture 阶段，覆盖 `.lyo-document` 等祖先滚动容器）与 `resize`，用 rAF 合并。
- 滚动时用**最后一次已知的指针坐标**重新计算命中块与手柄位置（指针坐标在 `pointermove` 时缓存）。
- 滚动导致指针落到命中区之外时，走与 `leave()` 相同的宽限期回退路径，**不得**残留旧位置。
- 滚动期间手柄**不隐藏**（wolai 也不隐藏），只做位置跟随。

### 3.3 嵌套列表项手柄与块能力

- **命中目标**：命中区内的纵坐标先按 F-031 的顶层二分定位到顶层块；若该顶层块是 `bullet_list` / `ordered_list` / `task_list`，再在**其内部**按纵坐标定位到具体的 `list_item` / `task_item`（可递归到任意深度）。命中目标记为 `{ topIndex, itemPos }`：`itemPos` 为该列表项在文档中的位置，顶层块为 `undefined`。
  - 递归时用 `view.nodeDOM(pos)` 取 DOM 矩形，取不到则回退到父级。
  - 表格单元格、引用/高亮块/折叠块的**内部段落**不做嵌套目标（保持现状，避免范围膨胀）。只对三类列表做嵌套。
- **手柄位置**：命中列表项时，手柄的 `y` 取该列表项**首行**的行盒顶；`x` 取该列表项内容盒左缘再向左偏移（见 §3.4 的缩进收敛后的实际值），使手柄紧贴子项左侧，与 wolai 图二一致。
- **块菜单与动作**：块菜单打开时作用于命中目标：
  - 目标为顶层块：行为完全不变。
  - 目标为列表项：`blockActions.ts` 新增基于**位置**的变体（`…AtPos(state, pos)`），语义如下：
    - **删除**：删除该列表项整个节点（含其子列表）。
    - **创建副本**：在该列表项之后插入同级副本。
    - **上移 / 下移**：在**同一父列表内**与相邻兄弟交换；已在首/末位时对应菜单项禁用。**不得**跨父列表移动。
    - **转换为**：把该列表项的内容转换为目标块类型，并**保持在原父列表中**（若目标类型不是列表项，则提升为父列表的同级兄弟；若父列表因此变空则一并移除空列表）。无法安全转换时该项不出现（与现有 `convertible` 判定一致）。
    - **颜色**：对该列表项的内容范围施加 `text_color` / `bg_color` 标记。
    - **复制块链接**：链接需能定位到列表项。建议 `lyo://<docId>#block-<topIndex>` 追加 `-item-<itemIndexPath>`（如 `#block-3-item-1-0`），**只要求稳定且可生成**，不要求本 Feature 实现跳转。
  - **插入块（`+`）**：目标为列表项时，在**该列表项之后**插入同级空段落并唤起斜杠菜单；`Alt` 修饰时插到该项之前。
- **右键菜单**：`contextmenu` 分支同样支持嵌套目标（当前用 `Array.from(view.dom.children).indexOf(block)` 取顶层索引），子列表项上右键应作用于该子项。
- **可访问性**：手柄的 `aria-label` 保持「插入块」「块操作」不变。

### 3.4 列表缩进收敛与层级标记

- **缩进**：把 `padding-inline-start` 从 `--lyo-space-6`（24px）收敛。新增 token `ui.size.list-indent`，建议值 `20px`（实施者可在 18–20px 间取值，需在 §6 记录实测视觉缩进）。嵌套层级**不再叠加额外 margin**。
- **列表项间距**：`li { margin-block: var(--lyo-space-1) }` 保持；`li > p:last-child` 的 `margin-block-end: 0` 保持。
- **层级标记**：
  - 第 1 层 `disc`（实心圆 `•`）
  - 第 2 层 `circle`（空心圆 `◦`）
  - 第 3 层及以上 `square`（实心方块 `▪`）
  - 有序列表保持 `decimal`，嵌套用 `lower-alpha` / `lower-roman`。
  - 用 CSS 选择器按嵌套深度切换（`:is(ul,ol) > li > :is(ul,ol)` 等），不得改 schema 或 DOM 结构。
- **竖向引导线**：嵌套列表（`li > ul` / `li > ol`）加 `border-inline-start: 1px solid var(--lyo-border-hairline)`，配合 `padding-inline-start`，位置落在子项标记左侧，与 wolai 图二一致。引导线颜色必须用 token。
- **待办列表**：`ul[data-type="task-list"]` 现有的 `list-style: none; padding-inline-start: 0` 与 `li[data-type="task-item"]` 的 grid 布局保持不变；嵌套的待办列表同样不加引导线（避免与复选框冲突）。
- **所有数值必须来自 token**，`check-tokens` 会拦截硬编码颜色/字号/行高/字体族。

### 3.5 其他丝滑打磨（同批次内，保持小范围）

- 手柄按钮 `:hover` 背景已有；补 `transition: background-color var(--lyo-duration-fast)`。
- 列表项悬停高亮：可选，若实现则用 `var(--lyo-surface-hover)` + `transition: background-color`，且不得引起布局位移。
- 不得改动 `.lyo-menu` / `.lyo-slash` / `.lyo-pill` 的定位逻辑。

## 4. 文件边界

- `packages/editor/src/LyoEditor.tsx`（手柄常驻挂载、transform 定位、滚动跟随、嵌套命中、块菜单目标、右键菜单目标）
- `packages/editor/src/blockHandle.ts`（嵌套命中与手柄坐标的纯函数）
- `packages/editor/src/blockActions.ts`（基于位置的变体）
- `packages/editor/src/editor.css`（过渡、列表缩进/标记/引导线；只能引用 `var(--lyo-*)`）
- `packages/design-tokens/tokens.json`（**加法**新增 `ui.size.list-indent`；如需其他 token 同样只加不改）
- `tests/editor.test.ts`（新增用例；不得删改既有断言）
- 本 spec 第 6 节

## 5. 验收标准

- **AC-034-01**：手柄平滑过渡。
  - 鼠标在同一命中区内跨块移动时，手柄位置以 `transform` 过渡（`transition-duration` 来自 token），不出现瞬移。
  - 手柄淡入淡出，不出现硬切；首次挂载不从 `(0,0)` 飞入。
  - 位移过大时不产生长距离飞行。
  - `prefers-reduced-motion: reduce` 下无过渡。
  - 样式只用 token。
- **AC-034-02**：滚动跟随。
  - 滚动文档时手柄持续跟随其命中块，不滞后、不残留旧位置。
  - 滚动后指针落在命中区外时，按宽限期回退。
  - 滚动不导致手柄闪烁或反复出现/消失。
- **AC-034-03**：嵌套列表项拥有手柄与块能力。
  - 悬停子列表项时，手柄出现在**该子项**左侧（不是父项）。
  - 块菜单的删除/创建副本/上移/下移/转换为/颜色/复制块链接对子项生效；上移/下移只在同一父列表内交换，首/末位禁用。
  - `+` 在子项之后（或 `Alt` 时之前）插入同级块。
  - 子列表项上右键菜单作用于该子项。
  - 顶层块与表格/代码块/图表/附件/图片的手柄行为不变。
- **AC-034-04**：列表缩进与层级标记。
  - 嵌套缩进明显小于现状（§6 记录实测像素），不再出现「范围太大」。
  - 第 1/2/3 层标记分别为 `•` / `◦` / `▪`；有序列表嵌套用 `lower-alpha` / `lower-roman`。
  - 嵌套列表有 token 色的竖向引导线，位置在子项标记左侧。
  - 待办列表外观与现状一致。
  - 全部数值来自 token，`check-tokens` 通过。
- **AC-034-05**：回归与门禁。
  - F-024 键位矩阵、F-028 选区与剪贴板、F-031 手柄命中与代码光标、F-032 自绘光标、F-026 颜色面板测试全部通过。
  - `just check`、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-034` 全部通过。
  - §6 记录 WebKit 实测数据（手柄过渡时长、滚动跟随、嵌套缩进像素值、标记截图）。

## 6. 实施记录（实施者填写）

- **AC-034-01** · Playwright WebKit 27.2 在 1250 × 720 视口运行生产构建，测得跨行 `transform` 过渡 180 ms，打开斜杠菜单时 `opacity` 过渡 120 ms。缓动分别取 `--lyo-ease-out` 和 `--lyo-ease-standard`。开启系统减少动态效果后，滚动跟随状态的计算样式为 `transition-property: none`。jsdom 验证手柄常驻挂载、定位后下一帧启用过渡，以及超过可视高度一半的位移跳过当次动画。
- **AC-034-02** · WebKit 中鼠标停在二级列表行，祖先滚动容器滚动 58 px 后，手柄在两次动画帧内对齐另一条二级项目，手柄和该项首行纵坐标同为 224 px，仍处于可见态。滚动时按帧重测位置，只保留透明度过渡。jsdom 验证捕获祖先滚动、窗口缩放后的重新命中，以及离开裁切区时 200 ms 后回到选区块。
- **AC-034-03** · WebKit 中二级项手柄与首行顶部对齐，操作按钮右缘距文字左缘 21 px。点开块菜单验证首项禁止上移、下移只与同父项交换，三级子项随整项移动。jsdom 验证递归命中和缺失 DOM 时回退、删除、复制、双向移动、转换、文字与背景色、链接、嵌套待办右键，以及 `+` / `Alt` 插入后打开斜杠菜单。插入使用同级列表项包裹空段落，随后写入斜杠触发符。提升为其他块时按原顺序拆分父列表，保留后段有序列表起始编号。转换到当前列表类型保留原列表项。
- **AC-034-04** · `ui.size.list-indent` 为 20 px。WebKit 测得普通列表首层文字相对列表容器左缘为 20 px，第二、三层每层为 21 px，包含 1 px 的 token 色引导线。第三层文字相对编辑区左缘 62 px。无序标记为 `disc / circle / square`，有序为 `decimal / lower-alpha / lower-roman`。待办文字偏移实测 26 px，首层与嵌套层引导线均为 0 px。[WebKit 标记与手柄截图](/tmp/lyo-f034-webkit.png)
- **AC-034-05** · `just check` 退出码 0，含 `check-tokens: ok`。`just verify` 退出码 0，10 项 harness 规则和夹具通过，9 个 Vitest 文件共 266 条通过（编辑器 155 条，F-034 新增 7 条），Rust 81 条、同步 Fuzz 5 条通过，Vite 生产构建完成（12.75 s）。F-024 / F-028 / F-031 / F-032 / F-026 回归包含在该轮验证中。`node scripts/harness/check-specs.mjs --verify-ac F-034` 输出 `check-specs: ok`。

文件边界补充。新增 token 后运行 `just gen-tokens`，同步了 §4 未列出的三个受版本控制的生成文件 `tokens.css`、`tokens.ts`、`tokens.typ`，以通过生成产物一致性门禁。浏览器证据来自 Playwright WebKit 的生产构建，原生 Tauri WKWebView 窗口待实机补测。
