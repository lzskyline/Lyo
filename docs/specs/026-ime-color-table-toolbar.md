# Spec 026: 中文输入法下的提示框与斜杠菜单、统一颜色面板、表格工具栏（Phase E）

- **Feature**: `F-026`
- **阶段**: P3（Opus 5.5 主控设计 / GPT-6.2 Sol 实施）
- **状态**: 已完成
- **依赖**: F-025（同样修改 `LyoEditor.tsx`、`editor.css`，必须在 F-025 落地后实施）

## 1. 背景与目标

用户 2026-12-04 第三轮反馈（附两张截图），主控核实如下：

| # | 现象 | 主控核实 / 根因 | 严重度 |
|---|---|---|---|
| R1 | 提示框（callout）「一输入中文内容就会样式消失」 | **未能复现**：headless Chrome（`Input.imeSetComposition`）、Playwright WebKit（`insertText`），以及在 WebKit 里按 `compositionstart → DOM 文本变更 → compositionend` 模拟 IME，callout 结构都保持不变。差异只可能在真实 WKWebView 的 IME 路径（Tauri 宿主），需要在真实 App 中复现。疑点（未证实）：空段落带 placeholder 节点装饰（`p.lyo-editor__placeholder > br.ProseMirror-trailingBreak`），容器 `::before` 带生成内容（`content: attr(data-icon)` 或 💡），WebKit 在空块中开始组合输入时可能替换掉外层 DOM，ProseMirror DOMObserver 重新解析时把 callout 丢掉 | 高 |
| R2 | 用中文输入斜杠查询（如 `/提示框`）时菜单直接消失，无法选中 | **已复现**（Chrome）：`slashMenu.ts` 在 `compositionstart` 和 `view.composing` 期间调用 `close()`，组合结束后不会重新打开，最终留下纯文本 `/提示`。R1 的用户描述很可能部分来自这里 | 高 |
| R3 | 块菜单「颜色」子菜单中，色块的卡片填充不统一 | 文字颜色行是白底卡片配彩色 A；背景颜色行是浅色填充、没有 A；「默认」是一条斜线。同时，文本气泡的文字/背景颜色弹层和表格单元格背景用的是另一套圆形 `.lyo-swatch`，全 App 有两套色块样式 | 中（美观） |
| R4 | 表格工具栏最后一个图标看不懂，鼠标悬停也没有提示 | 该按钮（单元格背景）只有 `aria-label`，没有 `data-tooltip`；图标 `paint` 是一个矩形加竖线，看不出含义 | 中 |
| R5 | 单元格背景弹层遮挡表格内容，并出现难看的横向滚动条，色块被截断 | `.lyo-color-popover` 宽度为 `--lyo-size-menu-wide`，`radiogroup` 是 `flex` 不换行，8 个色块（含按钮样式放大）溢出后出现滚动条；弹层向下展开，正好盖住表格首行 | 中 |

目标：对齐飞书、Notion：中文输入法下所有块输入和斜杠菜单都可用；全 App 只有一套色块样式；表格工具栏每个按钮都有提示，颜色面板不遮挡内容，也没有滚动条。

## 2. 非目标

- 不改 `schema.json` / `schema.ts` 的节点定义与属性。
- 不新增颜色（仍是 `semanticColors` 的 8 个，含 default）。
- 不改 F-024 / F-025 已定义的键盘规则。
- 不引入第三方 tooltip / popover 库。

## 3. 设计

### 3.1 R2：斜杠菜单支持输入法查询

- 组合输入期间**不关闭**菜单：去掉 `compositionstart` 中的 `close()`，`view.update` 在 `view.composing` 时保持当前菜单不变（不重新过滤、不关闭）。
- 组合结束后（`compositionend` 之后 ProseMirror 完成 DOM flush 时，可用与 `inputRules.ts` 相同的双 microtask，或在下一次 `update` 中 `!view.composing` 时），用提交后的文本重新计算 `editorMenuTrigger`，打开或过滤菜单，规则与英文输入完全一致（无匹配时的 `firstMiss` 逻辑保持不变）。
- 组合期间按 Enter、方向键交给输入法（`handleKeyDown` 已检查 `isComposing` / `keyCode 229`，保留）。组合结束后 Enter 选中当前项。
- 斜杠菜单项的中文标题与拼音别名已可匹配（`visibleSlashMenu` 现有逻辑），不需改动。
- `@` 提及等其它 `editorMenuTrigger` 同样适用。

### 3.2 R1：容器块内中文输入不丢结构

1. **先复现，再修**。实施者必须在真实 macOS App（`just dev` 或 debug 构建，开启 WKWebView Web Inspector）里用系统拼音输入法复现：分别在空的提示框、引用、折叠块正文、列表项中输入中文，以及先输入英文再输入中文；同时在 `dispatchTransaction` 打日志，记录 DOM mutation 和事务 steps，把复现步骤和根因写进本 spec 第 6 节。
2. **修复方向**（按根因选择，不限于此）：
   - 如果是 placeholder 节点装饰引起 WebKit 替换 DOM：改为不改变 DOM 结构的实现（例如只在 `p` 上加 `data-placeholder` 属性加 CSS `::before`，并在 `view.composing` 期间不移除、不增加装饰，避免组合期间重绘该节点）。
   - 如果是容器 `::before` 生成内容干扰 WebKit 的插入点：把图标改为 `contenteditable=false` 的 NodeView 子元素，或改为不参与编辑区的背景层。
   - 如果是 loro-prosemirror 在组合期间回写状态导致重绘：组合期间延迟同步，`compositionend` 后再提交（`ImeInputRuleGuard` 已有远端更新排队机制，可复用）。
3. **兜底不变量**：任一事务如果在 `view.composing` 期间（或带 `composition` meta）把一个非空容器（callout/blockquote/toggle/list_item/table_cell）替换为不含它的结构，应视为异常 DOM 解析，丢弃这一步并重新同步 DOM（如果 ProseMirror 的 API 允许实现，比如用 `filterTransaction` 拒绝 + `view.updateState`）。实施者评估可行性；不可行就写进第 6 节并说明。
4. 如果在真实 App 中仍无法复现：保留第 3 点的兜底，把复现过程写进第 6 节，状态由主控与用户确认。

### 3.3 R3：统一色块组件

全 App（块菜单「颜色」子菜单、文本气泡「文字颜色」「背景颜色」弹层、表格单元格背景面板）只保留一套色块样式，共用一个渲染函数或组件（例如在 `LyoEditor.tsx` 内抽出 `ColorSwatch`），以及同一组 CSS 类：

- 尺寸统一为 28×28（用已有 token，如 `--lyo-space-6`/`--lyo-size-*`；没有就在 `design-tokens` 增加一个尺寸 token），圆角 `--lyo-radius-sm`，`1px` 描边用 `--lyo-border-hairline`。
- 每个色块中央都显示字母「A」（`--lyo-type-14`，`--lyo-weight-medium`）：
  - 文字颜色：卡片底为 `--lyo-surface-elevated`，A 用对应的 `--lyo-semantic-<c>-text`；default 的 A 用 `--lyo-fg-primary`。
  - 背景颜色：卡片底为对应的 `--lyo-semantic-<c>-bg`，A 用 `--lyo-fg-primary`；default 为 `--lyo-surface-elevated` 底，A 用 `--lyo-fg-primary`。
  - 不再使用斜线表示「默认」。
- 状态统一：hover 时描边变为 `--lyo-border-default`；键盘当前项（`aria-current`）与 hover 相同；选中（`aria-checked=true`）为外圈 `0 0 0 2px var(--lyo-surface-elevated), 0 0 0 4px var(--lyo-accent)`，不改变卡片底色；禁用时 `opacity` 用现有禁用 token。
- 每个色块有 `data-tooltip`，取 `semanticColorLabels[color]`（文字行为「红色」，背景行为「红色背景」，default 为「默认」/「无背景」）。
- 布局：8 列网格，间距 `--lyo-space-1`，面板宽度由内容决定（`inline-size: max-content`），**永不出现滚动条**（`overflow: visible`）。

### 3.4 R4/R5：表格工具栏

- 工具栏中**每个**按钮都有 `data-tooltip` 与 `aria-label`（`commandButton` 统一补上；当前缺失的单元格背景按钮也要补）。顺便审计编辑器里所有只有图标的浮动 UI 按钮（文本气泡、块手柄、表格栏、代码块、图片工具），缺 `data-tooltip` 的一并补上。
- 单元格背景按钮：
  - 文案「单元格背景色」。
  - 图标换成油漆桶（在 `icons.ts` 新增 `paint-bucket`，16×16 描边风格与现有图标一致）；按钮底部显示一条 3px 高的当前颜色指示条（选区内混合颜色时显示中性色）。
  - 面板触发：**hover 打开**（延迟约 150ms），点击也可切换；离开按钮和面板后约 200ms 关闭；Esc 关闭；选色后立即应用并关闭。行为与块菜单子菜单一致。
  - 面板位置：**默认在工具栏上方展开**（工具栏本身位于表格上方，向上展开就不会遮挡单元格）；上方空间不足时才向下翻转，并且向下时要避开当前选中的单元格（水平错开，或贴在工具栏正下方且宽度为内容宽度）。
  - 面板内容使用 3.3 的统一色块，只有一行（背景色）。
- 文本气泡的「文字颜色」「背景颜色」弹层同样使用 3.3 的色块，并修复同样的溢出与滚动条问题。

## 4. 文件边界

- 允许修改：`packages/editor/src/slashMenu.ts`、`packages/editor/src/LyoEditor.tsx`、`packages/editor/src/editor.css`、`packages/editor/src/inputRules.ts`（仅在 R1 根因需要时）、`packages/editor/src/index.ts`（仅在 R1 根因需要时）、`packages/design-tokens/src/icons.ts`、`packages/design-tokens/` 的 token 源（新增尺寸 token 时）、`tests/editor.test.ts`、`tests/fixtures/editor/*`，以及 R1 需要的新容器 NodeView 文件。
- 禁止：改 schema、改 Rust、引入新依赖、硬编码颜色、字号、行高、字体族。

## 5. 验收标准

- **AC-026-01**：斜杠菜单在输入法组合期间保持打开；提交中文「提示」后菜单仍然打开，并过滤出「提示框」；随后按 Enter 插入 callout，且 `/提示` 文本被删除。组合期间按 Enter 不会选中菜单项。（测试：在 vitest 中模拟 `compositionstart`、`view.composing`、提交文本、`compositionend` 的事件序列，断言菜单状态与最终文档。）
- **AC-026-02**：在空的 callout、blockquote、toggle 正文、列表项中，以组合输入方式先后输入「你好」「世界」，文档结构保持不变（容器仍在，文本在容器内的段落里）。测试覆盖第 3.2 节的复现序列；第 6 节记录真实 App 的复现与修复说明。
- **AC-026-03**：块菜单颜色子菜单、文本气泡颜色弹层、表格单元格背景面板渲染的色块共用同一个类名或组件；每个色块都包含「A」，都有 `data-tooltip`；不存在斜线样式的 default 色块；CSS 中旧的 `.lyo-swatch` 圆形样式与 `.lyo-editor__block-swatch[data-color="default"]::after` 斜线被移除或合并。
- **AC-026-04**：所有颜色面板 `scrollWidth <= clientWidth`（没有横向溢出）；表格单元格背景面板在工具栏上方有空间时位于工具栏上方，与表格的矩形不相交。（单元测试断言定位函数的输出；主控用构建产物截图核验。）
- **AC-026-05**：表格工具栏所有按钮都有非空的 `data-tooltip` 与 `aria-label`；单元格背景按钮使用 `paint-bucket` 图标，带当前颜色指示条；hover 打开面板、移出后关闭、Esc 关闭、选色后关闭。
- **AC-026-06**：`just verify` 通过；`node scripts/harness/check-specs.mjs --verify-ac F-026` 通过。

## 6. 实施记录（实施者填写）

- **原生复现**。使用隔离的 `LYO_DATA_DIR` 启动 F-025 打包产物 `dist/mac/Lyo.app`。通过「/ → 提示框」插入空块，系统当前输入源为微信拼音。输入 `nihao` 后，无障碍树仍显示灯泡和拼音预编辑文本。按空格提交候选词「你哈哦」后，灯泡消失，重开同一测试文档也只显示正文文字。随后将 `MutationObserver` 和 `dispatchTransaction` 步骤记录加入临时 Tauri 调试构建，按同一路径输入得到拉丁文本，诊断未捕获原生故障事务。因此 placeholder、容器生成内容和 Loro 回写的参与情况仍待确认。
- **修复和回归**。提示框图标改为独立的不可编辑元素，正文由专用 NodeView 的 `contentDOM` 承载。IME 事务进入 Loro 前检查容器边界。如果唯一结构变化是原段落被提到容器外，则把提交文本放回原段落并保留容器属性，其余导致容器丢失的组合事务从上一次有效状态重绘。Vitest 直接把编辑区的提示框 DOM 替换为带「你好」的顶层段落，验证 ProseMirror 读回后仍保留提示框和新文本。另验证空提示框、引用、折叠块正文和列表项先后提交「你好」「世界」的 DOM 更新。Playwright WebKit 在构建产物上通过同样的 DOM 变更验证。修复后的 Tauri 应用可正常插入并编辑提示框，本次自动化只产生了拉丁文本，原生中文候选词提交仍待实机复验。
- **面板验收**。在 1360×860 的 Playwright WebKit 和 Chromium 中，块菜单、文字色、背景色和单元格背景面板均为 276px 内容宽，`scrollWidth === clientWidth`，色块均为 28×28。单元格面板距离工具栏上缘 6px，与表格分离。
- **门禁**。`just check` 和 F-024、F-025、F-026 的 `check-specs --verify-ac` 通过。默认并发复跑时，B-8 的 100 行 Excel 粘贴测试耗时 50.74ms，阈值为 50ms。使用 `VITEST_MAX_FORKS=2 NEXTEST_TEST_THREADS=4` 重跑 `just test` 和 `just verify` 通过，共 220 个 Vitest、74 个 Rust 测试、5 个 fuzz 测试和 10 项 harness 校验。
