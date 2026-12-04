# Spec 030: 空代码块中文输入法上屏导致 DOM 与文档脱钩（Phase E）

- **Feature**: `F-030`
- **阶段**: P3（Opus 5.5 主控诊断与设计 / GPT-6.2 Sol 实施）
- **状态**: 已完成
- **依赖**: F-028

## 1. 背景与根因（主控已复现）

用户 2026-12-04 在 macOS 正式包中反馈：某个 Python 代码块无法选中、没有语法高亮。屏幕上显示 `import asd`。

### 1.1 证据

- **存储内容**：vault 中该文档对应代码块的文本为 `"a'sd\n\n\n\n\n"`，与屏幕不一致。
- **Loro 操作历史**：
  - 用户先输入 `import`，删回 `i`，再输入 10 个换行。
  - 之后整块被清空，写入 `a'sd` 和 5 个换行。
  - `a'sd` 是拼音输入法组合过程中的 marked text。最终上屏的 `asd` 从未进入文档。

### 1.2 复现

复现环境是系统 WKWebView，与 Tauri 的 WebKit 相同。脚本通过 ObjC runtime 直接调用拼音输入法使用的 NSTextInputClient 接口：

- 组合输入：`setMarkedText:selectedRange:replacementRange:`
- 上屏提交：`insertText:replacementRange:`
- 按键：用 `NSEvent` 合成 Backspace 与 Enter

在空代码块中的复现步骤如下：

1. 空代码块的 DOM 为 `pre > code(contentDOM) > br.ProseMirror-trailingBreak`。
2. 依次组合输入 `a`、`a's`、`a'sd`。DOM 与 PM state 同步变化。
3. 调用 `insertText("asd")` 上屏。**WebKit 删除了已为空的行内 `<code>`，并把文本节点 `asd` 直接插到 `<pre>` 下。** 此时 PM state 仍为 `a'sd`。
4. 按 Enter。PM state 增加 `\n`，但它渲染进的是已脱离文档的 `<code>`，屏幕上的 DOM 仍是 `asd`。
5. 继续输入 `x`。DOM 变为 `asdx`，PM state 不变。

另外两组对照：

- **非空代码块**：在行首组合输入，行为正确。
- **改为块级 contentDOM**：注入 CSS `.lyo-code pre code { display: block }` 后，上屏文本留在 `<code>` 内，PM 读到 `asd`，后续 Enter 与输入均同步。问题完全消失。

### 1.3 根因

1. **WebKit 删除空的行内 `<code>`。** `codeBlockView.ts` 第 161 行把 contentDOM 创建为行内 `<code>`，CSS 未改其 display。块为空时，WebKit 在输入法提交时会删除这个空的行内元素，再把文本插入其父级 `<pre>`。
2. **NodeView 把这次变更当作外部变更忽略。** `ignoreMutation`（第 265–266 行）忽略所有 target 不在 contentDOM 内的变更：`mutation.type !== "selection" && !contentDOM.contains(mutation.target)`。`<pre>` 上的 childList 变更因此被丢弃，PM 不知道 DOM 已经改变。

### 1.4 后果

- 数据停留在组合中间态（`a'sd`），用户看到的文字与保存的文字不一致。
- 高亮装饰和后续 PM 渲染都写进了已脱离文档的 `<code>`，因此没有语法高亮。
- 对 `<pre>` 下裸文本的后续编辑全部丢失。
- 选区落在 PM 无法映射的 `#text < PRE` 位置，因此无法选中。

触发条件是在空代码块中用输入法上屏，也包括全选清空后再用输入法输入。用户主要用拼音输入，因此容易遇到。直接键入英文不会触发，Playwright 无法模拟输入法，所以 F-028 的复测没有发现这个问题。

### 1.5 ProseMirror 行为备注

prosemirror-view 1.44.0 的 `NodeViewDesc.parseRule`：

- 只要 contentDOM 未丢失，就以 `contentElement: this.contentDOM` 读取内容。
- `contentLost` 时，会在 `addedNodes` 中寻找新的元素作为内容；找不到就回退为 `Fragment.empty`。

所以如果只是不再忽略 `<pre>` 上的变更，PM 会读回旧 contentDOM 或空内容，用户上屏的文字仍会丢失。兜底层必须主动从 DOM 取回文本。

## 2. 非目标

- 不改 `packages/doc-schema/schema.json`、`schema.ts` 的节点语义，也不改 Rust 序列化。
- 不尝试恢复已经损坏的历史文档。文档中保存的就是当时的真实内容（例如 `a'sd\n\n\n\n\n`），只存在于 DOM 的编辑已无法找回。
- 不改 F-024 至 F-028 已有的键位、IME 守卫、剪贴板与选区高亮语义。

## 3. 设计

### 3.1 根治：contentDOM 不可被 WebKit 回收

二选一，实施者选择后在第 6 节说明理由：

- **方案 A（推荐，主控已验证有效）**：在 `editor.css` 中给 `.lyo-editor .ProseMirror .lyo-code pre > code` 设置 `display: block`。
  - 须确认 `white-space: pre`、`data-wrap="true"`、`overflow-x: auto` 横向滚动、内边距和行高不变。
  - 若块级 `<code>` 导致横向滚动宽度计算变化（例如长行不再撑开滚动区域），可配合 `min-width: max-content` 或 `width: fit-content` 等不含硬编码设计值的属性修正。
- **方案 B**：把 `<pre>` 本身作为 contentDOM，内部不再嵌套 `<code>`。
  - 须同步检查 `ignoreMutation`、F-028 高亮插件、复制按钮、`data-wrap` 和 schema `toDOM`/`parseDOM` 的读写路径。

### 3.2 兜底：结构被破坏时重新同步

即使根治后，也不能再出现静默脱钩。在 `codeBlockView.ts` 中：

1. **检测**：出现下列任一情况即视为结构被破坏。
   - 观察到 `<pre>` 上的 childList 变更，且 `<pre>` 下出现了 contentDOM 之外的节点（文本或元素）。
   - contentDOM 已不在 `<pre>` 中（`!pre.contains(contentDOM)`）。
2. **修复**：
   - 取回 `<pre>` 的可见文本。可复用 `schema.ts` 中 `codeBlockText` 的逻辑：保留换行，忽略 trailing `<br>`，不含头部按钮文字。
   - 正在组合输入时（`view.composing`），等 `compositionend` 之后再修复，避免打断输入法。
   - 用一个事务把该代码块正文替换为取回的文本。文本未变时不派发事务。这一步必须可撤销，并正常写入 Loro。
   - 把 contentDOM 放回 `<pre>`，移除 contentDOM 之外的游离节点。可以通过让 NodeView 返回 `update() === false` 等方式触发重建，或手动修复 DOM，但 PM 的 desc 树必须与 DOM 一致。
   - 光标放到原位置；无法映射时，放到被替换文本的末尾。
3. **约束**：
   - 头部（语言、自动换行、复制）和 `contenteditable=false` 区域的文字不得混入代码文本。
   - 不得把 `<pre>` 或头部之外的变更误判为结构被破坏。
   - 不得造成连续派发或死循环。

### 3.3 测试

- **Vitest（jsdom）兜底单测**：
  - 手动把 contentDOM 从 `<pre>` 中移除，并在 `<pre>` 下插入文本节点 `asd`，模拟 WebKit 的行为。
  - 触发 `view.domObserver.flush()` 或等待 MutationObserver 回调。
  - 断言：
    - 文档中该代码块文本变为 `asd`。
    - DOM 中 contentDOM 已回到 `<pre>`，没有游离文本。
    - 头部文字未混入正文。
    - 撤销一次后恢复原文本。
    - 再输入或按 Enter 时，DOM 与文档仍一致。
- **CSS 回归**：可以静态断言 `editor.css` 中存在 contentDOM 块级规则（方案 A），也可以断言 NodeView 结构（方案 B）。
- **WKWebView 实测**（必须做，结果记入第 6 节）：
  - 复现工具位于 `/tmp/lyo-diag/harness/`，用法见 `README.txt`。
    - `diag.html`、`diag.tsx`、`vite.diag.config.ts`、`public-diag/merged.bin` 是挂载 LyoEditor 的诊断页。
    - `ime.swift` 是 WKWebView 输入法驱动，可用模式为 `empty`、`start`、`empty-block`。
  - 这些文件只能临时复制进仓库，实测后必须删除，不得提交。
  - 也可以把这套工具整理为仓库内的可复用脚本，例如 `scripts/webkit-ime/`，但不得进入 `just check`/`just verify` 的默认门禁，并须在第 6 节说明。
  - 实测矩阵：
    - 空代码块：组合输入后上屏，再 Enter、再输入。
    - 全选代码块内容后，用输入法输入。
    - 非空代码块的行首、行中、行尾分别用输入法输入。
    - 每项都比对 DOM 文本、PM 文本和高亮 span 是否存在，并测试拖选。
  - 用修复前的代码跑 `empty` 模式，应能复现脱钩；修复后应不再复现。

## 4. 文件边界

- `packages/editor/src/codeBlockView.ts`
- `packages/editor/src/editor.css`（仅代码块相关规则，只能引用 `var(--lyo-*)` token）
- `packages/editor/src/schema.ts`（仅在需要复用或导出 `codeBlockText` 时修改，不改节点语义）
- `tests/editor.test.ts`，或新增 `tests/code-block-ime.test.ts`
- 可选：`scripts/webkit-ime/`（不进入默认门禁）
- 本 spec 第 6 节

## 5. 验收标准

- **AC-030-01**：在空代码块中，以及全选代码块内容后，用输入法组合并上屏 `asd`：
  - 文档中保存的是上屏文本 `asd`，不是组合中间态 `a'sd`。
  - DOM 与 PM 文本一致，`<pre>` 下没有 contentDOM 之外的节点。
  - 以第 6 节的 WKWebView 实测记录为证。
- **AC-030-02**：上屏之后：
  - 语法高亮 span 出现在可见 DOM 中。
  - 拖选能选中代码文本。
  - Enter 换行与后续输入始终保持 DOM 与文档一致。
  - 非空代码块中的输入法输入行为不变。
- **AC-030-03**：兜底重新同步。人为制造 contentDOM 脱离或 `<pre>` 下出现游离文本时：
  - 文本被取回到文档，并且可以一次撤销。
  - contentDOM 被放回 `<pre>`，头部文字不混入正文。
  - 组合输入期间不打断，不出现连续派发。
  - 有 Vitest 覆盖。
- **AC-030-04**：
  - 代码块布局、自动换行、横向滚动、内边距和行高与修复前一致；第 6 节记录截图或 `offsetWidth`/`scrollWidth` 比对。
  - 样式只使用 token。
  - F-028 的选区高亮、剪贴板往返和键位矩阵仍通过。
- **AC-030-05**：`just check`、`just verify` 和 `node scripts/harness/check-specs.mjs --verify-ac F-030` 全部通过。

## 6. 实施记录（实施者填写）

**AC-030-01 通过。** 采用方案 A，将 `pre > code` 设为块级，保留 ProseMirror 的内容容器和原有 DOM 结构。macOS 27.0.1 系统 WKWebView 经 `setMarkedText` 与 `insertText` 驱动。修复前空块上屏后 `pre` 下只有裸文本 `asd`，PM 仍为 `a'sd`。修复后空块和全选替换均上屏为 `asd`，DOM 与 PM 一致，`pre` 下只有一个 `code`。证据见 `/tmp/lyo-f030-baseline-empty.log`、`/tmp/lyo-f030-fixed-empty.log`、`/tmp/lyo-f030-fixed-all.log`。

**AC-030-02 通过。** 非空块在行首、行中、行尾上屏分别得到 `asdprint(42)`、`print(asd42)`、`print(42)asd`。五个场景的上屏、回车和后续输入均保持 DOM 与 PM 一致。Python 的 `asd` 本身没有高亮 token，续输 `print(42)` 后，五个场景均有可见的高亮 span。WKWebView 收到按下、移动、松开事件后，DOM 与 PM 均选中 `print`。矩阵驱动为 `/tmp/lyo-diag/ime/f030-matrix.swift`，完整输出见 `/tmp/lyo-f030-fixed-{empty,all,start,middle,end}.log`。

**AC-030-03 通过。** Vitest 覆盖了同批正文变更与容器脱离、Loro 写入及单次撤销、保留光标、组合期延迟恢复、保留换行、排除头部与不可编辑文本，以及文本相同时恢复 DOM 且零派发。WKWebView 诊断页强制还原行内布局后，原生上屏再次移除 `code`，恢复层重建容器并一次写入 `asd`。证据见 `tests/editor.test.ts` 的 F-030 测试、`/tmp/lyo-f030-vitest.log`、`/tmp/lyo-f030-fallback-empty.log`。

**AC-030-04 通过。** 仅在关闭自动换行时加 `min-width: max-content`，使长行保留滚动区域右侧内边距。修复前后 `pre` 的 `offsetWidth/scrollWidth/offsetHeight` 在关闭换行时均为 881/6655/55 px，在开启换行时均为 881/881/192 px。无换行时可滚动至 `scrollLeft=30`，开启后为 0。内边距均为 4/16/12 px，行高均为 22 px。样式沿用原有设计 token。F-028 选区、剪贴板和编辑器键位矩阵通过。证据见 `/tmp/lyo-f030-{baseline,fixed}-layout.log`、`/tmp/lyo-f030-verify.log`。

**AC-030-05 通过。** `just check`、`just verify` 和 `node scripts/harness/check-specs.mjs --verify-ac F-030` 通过。全量门禁包含 238 个 Vitest、80 个 Rust 测试、5 个同步 Fuzz 测试、10 条 harness 规则及 Vite 构建。默认并发的两次运行分别遇到 Excel 粘贴耗时和 10k 页面搜索 P95 超限（B-8）。将 nextest 并发设为 2 后完整通过。日志为 `/tmp/lyo-f030-check.log`、`/tmp/lyo-f030-verify.log`、`/tmp/lyo-f030-verify-ac.log`。
