# Spec 035: 视觉打磨批次（图标去重、交互过渡、侧栏动画、窄屏手柄、排版与样式收敛）

- **Feature**: `F-035`
- **阶段**: P3（主控诊断与 REA / GPT-6.2 Sol 实施）
- **状态**: ready
- **依赖**: F-034（手柄 transform 定位与常驻挂载）、F-016（Design Tokens 与图标集）

## 1. 背景

主控 2026-12-04 对项目做了全量视觉/UI 审查，定位到 7 项问题。其中第 5 项经 wolai 逆向分析后**部分修正**（见 §1.6），实际只需做排版与样式的收敛，不做激进的字号体系重构。

### 1.1 图标重复（真 bug）

`packages/design-tokens/src/icons.ts`：

```
row-above === row-below   路径完全相同：M3 3h10v4H3z M3 9h10 M8 10v4 M6 12h4
col-left  === col-right   路径完全相同：M3 3h4v10H3z M9 3v10 M11 7v4 M9 9h4
```

四个图标在表格工具栏里相邻排列（`LyoEditor.tsx` 的 `commandButton(addRowBefore, "在上方插入行", "row-above")` 等），用户看到两个相同图标 + 两个相同图标，只能靠 tooltip 区分方向。

**要求**：重画为方向可辨的四个图标。参考现有 `row-delete` / `col-delete` 的区分方式（横线 vs 竖线）。建议语义：

- `row-above`：表格轮廓 + **上方**新增一行的强调线（新增行在顶部）
- `row-below`：表格轮廓 + **下方**新增一行的强调线（新增行在底部）
- `col-left`：表格轮廓 + **左侧**新增一列的强调线
- `col-right`：表格轮廓 + **右侧**新增一列的强调线

约束：保持 16×16 viewBox、1.5 stroke、round cap/join，与其余图标风格一致。**不得**改变 `IconName` 联合类型（不新增/删除名字），以免影响调用方。

### 1.2 交互态缺少过渡

主控逐条核查 `packages/ui/src/ui.css`（1920 行）中交互元素的 CSS，全文件只有 **4 处** `transition`（`.lyo-btn`、`.lyo-tile`、`[data-tooltip]`、以及 reduced-motion 兜底）。

以下高频 hover 元素**完全没有过渡**，hover 背景/文字色是硬切：

| 选择器 | hover 变化 | 现状 |
|---|---|---|
| `.lyo-tree-row` | 背景 | 无过渡 |
| `.lyo-icon-btn` | 文字色 | 无过渡 |
| `.lyo-menu-item` | 背景 | 无过渡 |
| `.lyo-crumb` | 背景 | 无过渡 |
| `.lyo-home-row` | 背景 | 无过渡 |
| `.lyo-tabs [role="tab"]` | 文字色 / 下划线 | 无过渡 |

**要求**：为上述元素补 `transition`，**统一使用** `var(--lyo-duration-fast) var(--lyo-ease-standard)`（120ms），与 `.lyo-btn` 现有写法一致。属性只过渡实际变化的属性（`background-color` / `color` / `box-shadow`），**不要**写 `transition: all`。

- 侧栏树行：过渡 `background-color`。
- 图标按钮：过渡 `color` 与 `background-color`。
- 菜单项：过渡 `background-color`。
- 面包屑：过渡 `background-color` 与 `color`。
- 首页列表行：过渡 `background-color`（注意 hover 作用在 `td` 上）。
- Tab：过渡 `color` 与 `box-shadow`。

**约束**：
- 不得给 `display` / `width` / `height` 等布局属性加过渡（`.lyo-tree-add` / `.lyo-tree-menu` 用 `display` 切换，**保持不动**）。
- 现有 `@media (prefers-reduced-motion: reduce)` 的全局兜底已把 `transition-duration` 设为 `0ms`，无需重复处理。
- 不得改动 `.lyo-menu` / `.lyo-slash` / `.lyo-pill` 的定位逻辑。

### 1.3 侧栏折叠/展开瞬移

`.lyo-workspace[data-left="closed"] .lyo-left` 用 `display: none`（`ui.css` 约第 36 行），`display` 无法过渡。点击侧栏开关时，256px 区域瞬间消失，右侧内容瞬间左移。

**要求**：把侧栏与右栏的折叠改为**宽度过渡**。

- 方案（推荐）：把 `--lyo-shell-left` / `--lyo-shell-right` 从 `0px` / `256px` 的硬切换改为可过渡的 grid 列宽，并给 `.lyo-workspace` 加 `transition: grid-template-columns var(--lyo-duration-base) var(--lyo-ease-standard)`。注意 CSS 变量本身不可过渡，必须让 `grid-template-columns` 本身参与过渡（即声明里直接用 `var(--lyo-shell-left)`，并对 `grid-template-columns` 加 transition）。
- 折叠时侧栏内容需要被裁剪，避免文字溢出：给 `.lyo-left` / `.lyo-right` 加 `overflow: hidden`（`.lyo-left` 已有；`.lyo-right` 需补）。
- **不得**改动 `<900px` / `<1280px` 断点下侧栏/右栏的 `position: fixed` 浮层行为。
- **不得**改动 `.lyo-workspace` 的 `grid-template-areas` 与 DOM 结构。
- 实施者需在 §6 说明所选方案，并记录折叠动画时长。

### 1.4 窄屏块手柄溢出

- 手柄定位在编辑器左缘 **56px** 之外（`gutterWidth 48 + gutterGap 8`，见 `blockHandle.ts` 的 `blockHandleLeft`）。
- `.lyo-document-body` 的 `padding-inline` 正好 **56px**（`--lyo-size-doc-pad-inline`），刚好够，零余量。
- `<899px` 时 `padding-inline` 降到 **12px**（`ui.css` 约第 967 行），手柄失去容身之处。

主控确认 `editor.css` 与 `blockHandle.ts` 中**没有任何窄屏处理**。窄屏下手柄会被 `.lyo-document` 的 `overflow: auto` 裁掉，或挤出横向滚动条。

**要求**：在窄屏（与 `.lyo-document-body` 的 `padding-inline` 降级断点保持一致，即 `<899px`）给出手柄的可访问方案，二选一并在 §6 说明理由：

- **方案 A（推荐）**：把窄屏的 `--lyo-size-doc-pad-inline` 提升到能容纳手柄的最小值（如 `var(--lyo-size-gutter) + var(--lyo-space-2)` = 56px），保持手柄在正文外侧。需评估对窄屏正文可用宽度的影响（正文区 `<899px` 时至少还有 `899 - 56*2 = 787px`，可接受）。
- **方案 B**：窄屏隐藏 `.lyo-gutter`，并保证块操作仍可通过右键菜单与键盘完成（右键菜单已支持块操作）。

**约束**：不得改变宽屏（`>=899px`）的现有手柄位置与命中逻辑（F-034 已验收）。

### 1.5 样式重复与硬编码

`packages/editor/src/editor.css`：

- `data-bg-color` 的 8 个语义色各写了一份**完全相同**的 `border-radius: 2px; padding-block: 1px; box-decoration-break: clone;`（8 份重复），且 `2px` / `1px` 是硬编码。
- `data-type="callout"` 的 8 个 tone 各写了一份 `--lyo-callout-bg` / `--lyo-callout-ring` 赋值（8 份结构重复）。
- 另有零散硬编码：`gap: 10px`（task-item）、`inline-size/block-size: 16px`（task 复选框）、`inline-size: 5px / block-size: 9px`（勾选标记）。

`scripts/harness/check-tokens.mjs` 只拦截颜色 / 字号 / 行高 / 字体族，**抓不到圆角与内边距**，所以这些硬编码能通过门禁。

**要求**：

- 把 `data-bg-color` 的公共部分合并为一条选择器（例如 `:is([data-bg-color="gray"], [data-bg-color="red"], ...)` 或 `[data-bg-color]`），8 条规则只保留各自的 `background`。
- 把 `callout` 的 8 个 tone 合并为「一条公共规则 + 每 tone 只覆盖 `--lyo-callout-bg`」；`--lyo-callout-ring` 可由 `--lyo-callout-bg` 经 `color-mix` 推导，或保留每 tone 一行赋值但去掉其他重复属性。
- 圆角与内边距改用 token。`tokens.json` 的 `ui.radius` 已有 `xs: 4px`，`ui.space` 已有 `half: 2px`。若需要 `2px` 圆角或 `1px` 内边距，**在 `ui.radius` / `ui.space` 中按命名规范加法新增**（如 `radius.2: 2px`、`space.px: 1px`），**不得**在 CSS 里写裸值。
- `gap: 10px` 等零散硬编码：若能映射到既有 token（`space-2` = 8px / `space-3` = 12px）则改用 token；映射会明显改变视觉的，改用新增 token 并在 §6 记录。
- **不得**改变这些规则的**视觉结果**（合并后渲染应与现在一致），除非 §6 明确记录了有意的调整。

### 1.6 排版：经 wolai REA 后的修正结论

主控解包 `/Applications/wolai.app` 的 `app.asar` 与 Service Worker 缓存中的 `commons_58283a33aee8.4803d37f.css`，提取到 wolai **编辑器正文区**的真实排版（该 CSS 以 2x 设计稿坐标书写，实际渲染为 1x）：

| 层级 | wolai 原始 | 1x 实际 | 行高比 | 字重 |
|---|---|---|---|---|
| 正文 | 30px / 48px | 15px / 24px | 1.60 | — |
| H1 | 50px / 66px | 25px / 33px | 1.32 | 700 |
| H2 | 44px / 50px | 22px / 25px | 1.14 | 700 |
| H3 | 38px / 50px | 19px / 25px | 1.32 | 700 |
| H4 | 34px / 50px | 17px / 25px | 1.47 | 700 |
| H5 | 30px / 50px | 15px / 25px | 1.67 | 700 |

**修正主控先前的判断**：

- 主控先前把「H4 = 16px 只比正文 15px 大 1px」列为缺陷。**REA 表明这是行业通行做法**：wolai 的 H5 与正文**完全同字号**（都是 15px），纯靠字重 700 区分。飞书、Notion 同理。**因此不改 H4 字号。**
- wolai 正文行高比 1.60，Lyo 现为 1.70，**接近且都合理，不改**。
- wolai 提供 `smallText` / `compactText` / `looseText` 三档正文行高（48 / 43 / 47 px @2x，即 24 / 21.5 / 23.5 px @1x）与 `blockMargin` 设置。Lyo 只有一个固定值。**本 Feature 不做多档密度**（属功能新增，另行排期）。

**本 Feature 实际要做的排版调整（保守）**：

1. **段落间距**：`typography.paragraph_gap` 现为 `6px`，正文行盒 25.5px，段落间只有 0.4 行呼吸感，长文易糊成一片。提升到 **10px**（≈0.4 行 → 0.4 行不变，但绝对值从 6 → 10）。实施者需在 §6 记录调整前后的实测像素，并确认列表项、引用块、折叠块内的段落间距未被放大（这些地方有各自的 `margin-block-end: 0` 兜底规则）。
2. **UI 字号层级收敛**：`ui.css` 中 `type-13` / `type-12` / `type-11` 三档占 38 处中的 27 处（71%），13px 与 12px 只差 1px，层级难辨。**不做激进合并**（会牵动全站）。只做一件事：确认侧栏区块标题（`.lyo-left h2` / `.lyo-right h2`，现为 12px tertiary）与树行文字（13px）的层级是否可读；若不可读，把区块标题下调到 `type-11` 或上调字重，**在 §6 记录所选方案与理由**。改动必须限定在这两个选择器。
3. **页面标题与 H1 层级**：页面标题 32px、文档内 H1 26px，差 6px。**不改**，仅在 §6 记录现状与理由（页面标题属于文档外层，H1 属于正文，两者不同层级，6px 差值可接受）。

### 1.7 代码字体栈回落（B-10）

`tokens.json` 的 `fonts.code` 为 `"JetBrains Mono, SF Mono, Consolas, monospace"`。

- macOS **不预装** JetBrains Mono（项目也未打包）。
- **WebKit 不能按名称访问 SF Mono**（系统以 `SFNSMono.ttf` 形式提供，非注册字体族）。
- 结果：实际回落到 `monospace` → macOS 上是 **Courier**，等宽**衬线**体，与 PingFang SC 正文放一起非常不搭。

wolai 的对应做法（REA 所得）：

- 行内代码：`font-family: SFMono-Regular, Consolas, 'Liberation Mono', Menlo, monospace`
- 代码块字体选项之一：`iawriter-mono, Menlo, 'Roboto Mono', 'Ubuntu Mono', Courier, monospace`

关键点：wolai 用的是 **`SFMono-Regular`**（PostScript 名）而非 `SF Mono`（族名），并且把 **`Menlo`** 放在前面。`Menlo` 是 macOS 预装的真实字体族（本机 `/System/Library/Fonts/Menlo.ttc` 存在）。

**要求**：把 `fonts.code` 改为能在 macOS 上稳定命中的栈：

```
"JetBrains Mono, SFMono-Regular, Menlo, Consolas, monospace"
```

- 保留 `JetBrains Mono` 在首位（用户若自行安装即可生效）。
- 加入 `SFMono-Regular` 与 `Menlo`，确保 macOS 默认落到无衬线等宽体。
- **不要**打包字体文件（体积与离线不变量成本过高）。
- 同步 `just gen-tokens` 更新生成产物。
- 在 §6 记录改后 WebKit 中实际命中的字体族（可用 `getComputedStyle` 无法直接得知，需用 canvas 测量或 `document.fonts.check` 辅助判断；若无法可靠验证，如实说明）。

**关闭 backlog B-10**。

## 2. 非目标

- 不改 doc-schema、Rust、IPC、同步协议。
- 不新增图标名、不删除图标名（`IconName` 联合类型不变）。
- 不做正文密度多档切换（`smallText` / `compactText` / `looseText`）——属功能新增，另行排期。
- 不改 H1–H4 字号、不改正文行高比、不改页面标题字号。
- 不改 `<900px` / `<1280px` 断点下侧栏与右栏的浮层行为。
- 不改表格/代码块/图表/附件/图片块的手柄行为。
- 不改 F-034 已验收的手柄过渡、滚动跟随、嵌套命中语义。
- 不改任何块菜单条目与动作语义。

## 3. 文件边界

- `packages/design-tokens/src/icons.ts`（重画 4 个图标）
- `packages/design-tokens/tokens.json`（**加法**：可能的 radius / space token、`fonts.code` 替换、`typography.paragraph_gap` 调整）
- `packages/design-tokens/src/generated/*`（`just gen-tokens` 同步）
- `packages/ui/src/ui.css`（交互过渡、侧栏宽度动画、窄屏手柄方案、侧栏标题层级）
- `packages/editor/src/editor.css`（样式合并、硬编码 token 化）
- `packages/editor/src/blockHandle.ts`（仅在选方案 B 时需要改）
- `tests/editor.test.ts` 或 `tests/ui-foundation.test.ts`（新增用例；**不得删改既有断言**）
- 本 spec 第 6 节

## 4. 验收标准

- **AC-035-01**：表格工具栏四个方向图标可区分。
  - `row-above` / `row-below` / `col-left` / `col-right` 四个路径**两两不同**，且视觉上能看出新增行/列在表格的哪一侧。
  - 图标风格与现有图标一致（16×16、1.5 stroke、round cap/join）。
  - `IconName` 类型未变，既有调用方不受影响。
- **AC-035-02**：交互态有 token 过渡。
  - §1.2 表格列出的 6 类元素 hover 时均有 `transition`，时长与缓动来自 token（`--lyo-duration-fast` / `--lyo-ease-standard`）。
  - 只过渡实际变化的属性，不使用 `transition: all`。
  - 不给布局属性（`display` / `width` / `height`）加过渡。
  - reduced-motion 下无过渡（依赖既有全局兜底）。
- **AC-035-03**：侧栏与右栏折叠有宽度过渡。
  - 折叠/展开时侧栏与右栏以宽度动画收起/展开，不再瞬移。
  - 折叠过程中侧栏内容被裁剪，不出现文字溢出或横向滚动条。
  - `<900px` / `<1280px` 的浮层行为不变。
  - DOM 结构与 `grid-template-areas` 未变。
- **AC-035-04**：窄屏手柄可用。
  - `<899px` 时手柄不被裁剪、不产生横向滚动条。
  - 宽屏（`>=899px`）手柄位置与命中逻辑不变。
  - §6 记录所选方案与理由。
- **AC-035-05**：样式收敛且视觉不变。
  - `data-bg-color` 的 8 份重复合并；`callout` 的 8 个 tone 重复收敛。
  - `editor.css` 中不再有裸 `px` 圆角/内边距/间距（除非 §6 记录了理由）。
  - 合并后渲染结果与合并前一致（除非 §6 记录了有意调整）。
  - `check-tokens` 通过。
- **AC-035-06**：排版与代码字体。
  - 段落间距提升到 10px，§6 记录实测像素，且列表项/引用块/折叠块内的段落间距未被误放大。
  - H1–H4 字号、正文行高比、页面标题字号**未改动**。
  - 侧栏区块标题层级若调整，只改 `.lyo-left h2` / `.lyo-right h2`，§6 记录理由。
  - `fonts.code` 含 `SFMono-Regular` 与 `Menlo`；§6 记录 macOS 上实际命中的字体族（无法可靠验证则如实说明）。
  - backlog B-10 关闭。
- **AC-035-07**：回归与门禁。
  - F-016 / F-017 / F-019 / F-022 / F-026 / F-031 / F-032 / F-034 的既有测试全部通过。
  - `just check`、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-035` 全部通过。
  - §6 记录实测数据（过渡时长、折叠动画时长、段落间距像素、代码字体命中结果）。

## 5. 实施记录（实施者填写）

环境为 macOS 27.0.1，Playwright WebKit 27.2。工具栏、侧栏与手柄使用 Vite 生产构建测量。排版和样式使用同一份 DOM 分别加载修改前后的 CSS 与生成 token。

- **AC-035-01** 四条路径两两不同。用表格边框和分隔线表示当前行或列，边框外的加号标出插入方向。实际表格工具栏截图依次显示上、下、左、右四个图标。图标继续使用 16×16 viewBox、1.5px 描边及圆角端点和连接。
- **AC-035-02** 六类交互元素共用 `--lyo-duration-fast` 与 `--lyo-ease-standard`。WebKit 对六类元素各触发一次 hover，颜色或背景过渡的 `transitionend.elapsedTime` 均为 120ms。首页过渡加在实际变色的 `td` 上，Tab 的选中线通过 `box-shadow` 过渡。减少动态效果开启时，网格与图标按钮的计算过渡时长为 0ms。
- **AC-035-03** 桌面网格列使用 180ms 的 `grid-template-columns` 过渡。1440px 视口实测左栏 256↔0px、右栏 240↔0px，开合四次均收到 180ms 的过渡结束事件。采样中左栏收起经过约 135px，右栏经过约 127px。栏内裁剪生效，工作区额外横向滚动宽度为 0px。右栏桌面态保留纵向滚动，收起时使用 `overflow: hidden`。右栏内边距移至已有 section，两栏分隔线用内阴影绘制，使外框可收至 0px。1100px 的右栏和 390px 的左栏仍按原浮层定位及关闭路径工作。
- **AC-035-04** 采用方案 A，沿用 56px 正文侧边距，保留直接操作手柄的入口。899px、720px、390px 三个视口下的正文净宽依次为 688px、608px、278px。每处实测手柄宽 48px，距正文左缘 56px，可命中且文档额外横向滚动宽度为 0px。720px 下点击手柄可打开块菜单。
- **AC-035-05** 八种高亮共用 2px 圆角、1px 块向内边距及装饰规则。Callout 共用一个边线混色公式，各 tone 继续使用原有背景和语义文字色，灰色由默认规则覆盖。浅色与深色中，修改前后的高亮背景、圆角、内边距和装饰，以及 callout 背景、边线、内边距和圆角逐项一致。待办行间隙 10px、复选框 16×16px、勾选标记 5×9px 的计算值一致。现有 F-017 回归断言直接读取任务列表的 `grid-template-columns: 16px` 字面量，因此保留这条网格列宽声明。
- **AC-035-06** 浅色与深色均测得正文顶层相邻段落净间距从 6px 调至 10px，列表项、引用、折叠块内的相邻段落均为 6px。容器尾段外边距实测分别为 0px、6px、0px。侧栏区块标题保留 12px，字重从 500 提至 600，使其与 13px、常规字重的树行更易区分。正文行高比为 1.70，H1–H4 分别为 26、22、18、16px，页面标题为 32px。页面标题与 H1 的 6px 差值区分文档外层标题和正文标题。代码字体栈按要求加入 SFMono-Regular 与 Menlo，并重新生成 CSS、TS 和 Typst token。28px ASCII 样本在 WebKit canvas 上的宽度 539.4375px、像素指纹 3093301536 与显式 Menlo 匹配。SFMono-Regular、JetBrains Mono、Consolas 的测试结果与通用等宽对照组一致。B-10 的字体回落问题已修复，roadmap 由主控验收时更新。
- **AC-035-07** `just check`、`just verify` 和 `node scripts/harness/check-specs.mjs --verify-ac F-035` 均退出 0。`just verify` 通过 10 条 harness 规则及反例、273 项 Vitest、81 项 Rust 测试、5 项同步 fuzz 和 Vite 生产构建。新增 7 条带 AC 编号的回归用例，既有断言全数通过。
