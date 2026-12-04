# Spec 028: 代码块与跨块选区 / 剪贴板修复（Phase E）

- **Feature**: `F-028`
- **阶段**: P3（Opus 5.5 主控设计 / GPT-6.2 Sol 实施）
- **状态**: 进行中
- **依赖**: F-027

## 1. 背景与目标

用户 2026-12-04 在 macOS 正式包（WKWebView）中反馈：

1. 有的代码块正常，有的代码块按 Enter 不换行、内容无法选中。
2. 跨多个块选中后显示效果很差：整块蓝色高亮、代码块下方出现奇怪间隙、图片占位文字「添加图片」也被选中、气泡工具栏出现。
3. 跨块选区无法删除。
4. 剪切 + 粘贴后代码块内容丢失，位置也有错位。

主控在 Chrome（CDP）中复现与定位的结论：

- **根因 A：粘贴后的代码块文本带有行内 `code` mark。**
  - `schema.ts` 的 `code_block` 没有 `marks: ""`，剪贴板 HTML `<pre><code>…</code></pre>` 解析时 `code` mark 的 `parseDOM: [{tag: "code"}]` 命中内层 `<code>`。
  - 结果：代码块 DOM 变成 `pre > code(contentDOM) > code(mark) > text`。
  - 这就是「有的正常有的异常」的分界：经过复制/剪切粘贴或其他 HTML 导入路径产生的代码块，正文被行内代码样式包住。
  - Chrome 中 Enter 仍可用，但 End 键定位异常。WKWebView 中更可能出现 Enter 失效、无法选中。
  - Rust 导出用 `text_content()`，因此不受影响。
- **根因 B：没有通用的删除选区命令。**
  - 编辑器未引入 `prosemirror-commands` 的 `baseKeymap`。
  - `keymap.ts` 的 `applyBackspace` 在选区非空时返回 false，Delete 只处理 NodeSelection。
  - 因此跨块 TextSelection 的 Backspace/Delete 交给浏览器原生 contenteditable 删除。跨越代码块的 `contenteditable=false` 头部（语言/自动换行/复制）或图片 NodeView 时，原生删除无效或结果错乱。
  - 实测：从代码块内拖选到最后一段末尾后按 Backspace，文档不变。
- **问题 C：选区渲染。**
  - WebKit 会把原生选区画在块级盒子与不可编辑 chrome 上。
  - 图片占位（`imageView.ts` 中的 `.lyo-image__placeholder`「添加图片」/「上传本地图片」）和代码块头部按钮文字都可被选中，并进入 `getSelection().toString()`。
- **问题 D：剪切后留位与粘贴位置。**
  - 剪切后原位置留下一个空段落（带占位提示）。
  - 粘贴的块级内容插入后选区/位置可能错位。
  - 需要在 WebKit 中实测确认并修正。

目标：任何来源的代码块行为一致；跨块选区可删除、可剪切粘贴往返无损；选区视觉与飞书/Notion 接近（只高亮文本，块 chrome 不被选中）。

## 2. 非目标

- 不改 `packages/doc-schema/schema.json`，不新增节点或属性。
- 不改 Rust 序列化（`export.rs` 已用 `text_content()`）。
- 不改 F-024~F-026 已有的 Enter/Backspace 容器语义、IME 守卫与斜杠菜单行为（仅在选区非空时新增删除选区分支）。
- 不引入新的运行时依赖（如确需 `prosemirror-commands`，须与已锁定的 prosemirror 版本兼容，并在第 6 节说明理由；优先用 `tr.deleteSelection()` 自行实现）。

## 3. 设计

### 3.1 代码块禁止 mark（根因 A）

- `schema.ts` 的 `code_block` 增加 `marks: ""`，与 ProseMirror 官方 schema 一致。
- `code_block` 的 parseDOM 让 `pre` 直接取纯文本（例如 `getContent` 返回 `schema.text(dom.textContent)`，空串时返回空 Fragment），不再让内层 `<code>`/`<span>`/`<b>` 产生 mark。保留 `data-language`、`data-wrap` 读取。
- 旧数据兼容（零丢数）：已有文档（Loro 快照）里代码块文本若带 mark，加载时不得抛错或丢字。
  - 需要一个规范化步骤，例如 appendTransaction 或加载后一次性 `removeMark`，把代码块内的 mark 去掉、只保留文本。该修复事务不进入撤销栈或不影响用户撤销体验。
  - 实施者须确认 `loro-prosemirror` 从 Loro 构建 PM 节点时，schema 的 `marks: ""` 不会让节点构造抛错。
  - 若会抛错，则改为不加 `marks: ""`，只做 parse + 规范化两层防线，并在第 6 节记录取舍。
- `clipboardNormalizer.ts` 对 `<pre>` 的处理同样只产出纯文本代码块，并保留语言、换行属性与换行符。

### 3.2 删除选区（根因 B）

- `keymap.ts`：Backspace / Delete 在选区非空（TextSelection 跨块或块内、AllSelection、CellSelection 除外交给 tables）时执行 `tr.deleteSelection()`，dispatch 并返回 true，单步可撤销。
- 删除后若在文档末尾/容器内留下非法或空结构，按现有 `replaceBlocks` 规则补空段落。
- 在跨块非空选区上直接输入字符或中文 IME 上屏时，同样先删除选区再插入，不能残留或吞字。若浏览器原生路径已正确就无需改动，但必须有测试覆盖。

### 3.3 剪切 / 粘贴

- 剪切（`Mod-x`）跨块选区：被剪部分从文档中移除，不在原处留下多余空段落，除非文档因此为空或 schema 需要。
- 粘贴：包含代码块的剪贴板（PM 自身 `data-pm-slice` HTML 与外部纯 `<pre><code>` HTML 两种）粘贴后：
  - 代码块数量、文本（含换行）、`language`、`wrap` 与原文一致，无 mark；
  - 插入位置在光标处；粘贴后光标位于粘贴内容末尾；
  - 不会把块级内容错位插到别的块里（如插进相邻代码块内部）。
- 光标在代码块内粘贴多块内容时，保持现有「代码内粘贴纯文本」行为。

### 3.4 选区视觉（问题 C）

- `user-select: none`：图片占位与上传按钮、代码块头部 `.lyo-code__head`，以及其他 `contenteditable=false` 的块 chrome（如 toggle 箭头、复选框，若存在同类问题）。
- 选区高亮只作用于文本：通过 `::selection` 与 token 颜色（`var(--lyo-*)`，若缺少选区色 token，按设计 token 流程新增）统一选区底色。
  - 非文本元素（代码块容器、图片 figure、hr、块间 margin）不出现整块蓝色。
  - 如需对被选中的原子块做可视提示，用 ProseMirror 的 `ProseMirror-selectednode` 类而不是原生选区。
- 跨块选区时代码块下方无异常间隙（检查 `pre`/`code` 尾部换行与 `ProseMirror-trailingBreak` 在选区下的高度）。
- 跨块（多于一个 textblock）选区时不弹出行内格式气泡工具栏，或仅在适用时出现（与飞书一致：跨块选区可保留气泡，但不能遮挡或错位）。实施者需给出明确规则并测试。

### 3.5 WebKit 实测

- jsdom 无布局，选区视觉、Enter、原生输入问题必须在 WebKit 中复测。
- 方法：Playwright WebKit（`~/Library/Caches/ms-playwright/webkit-*`，可在 `/tmp` 下装 `playwright-core`），或 `just release mac` 后的正式包。
- 第 6 节须记录复测方法、步骤和结果：
  - 新建 / 粘贴 / 重新打开三类代码块里 Enter、选中、End；
  - 跨块 Backspace / Delete；
  - 剪切粘贴往返；
  - 选区截图观察。

## 4. 文件边界

- `packages/editor/src/schema.ts`（仅 `code_block` 的 marks/parseDOM）
- `packages/editor/src/keymap.ts`
- `packages/editor/src/clipboardNormalizer.ts`
- `packages/editor/src/LyoEditor.tsx`（`handlePaste`/剪切、规范化 plugin 挂载、气泡工具栏显示条件）
- `packages/editor/src/codeBlockView.ts`、`packages/editor/src/imageView.ts`
- `packages/editor/src/editor.css`
- `packages/design-tokens`（仅在缺少选区色 token 时按规范新增）
- 新增或修改的编辑器 plugin 文件
- `tests/editor.test.ts`、`tests/fixtures/editor/keymatrix.yaml`
- 本 spec 第 6 节

## 5. 验收标准

- **AC-028-01**：
  - 带行内 code/粗体等 mark 的 HTML `<pre><code>`、PM 自身复制的代码块 HTML、外部 `<pre>` 粘贴后，代码块文本节点无任何 mark，DOM 中 contentDOM 内不存在嵌套 `<code>`/`<strong>` 等 mark 元素。
  - 含带 mark 代码块文本的旧文档快照加载后不抛错、不丢字，mark 被清除。
  - 上述三种代码块与斜杠菜单新建的代码块中，Enter 插入换行、拖选可选中文本、End/Home 定位正确。
- **AC-028-02**：
  - 从代码块内部拖选到后续段落（跨代码块、图片、普通段落）后，Backspace 与 Delete 都能删除整个选区，且一次撤销即可完整恢复。
  - 在跨块选区上直接输入字符替换选区。
  - 纯段落内选区删除行为不变；F-024 的容器 Enter/Backspace 键位矩阵仍通过。
- **AC-028-03**：
  - 跨块选区剪切后，原位置不残留多余空段落。
  - 在另一处粘贴后，段落与代码块的顺序、文本（含换行）、`language`、`wrap` 与剪切前一致，代码块无 mark，光标落在粘贴内容末尾。
  - 外部纯 `<pre><code>` 粘贴同样正确。
- **AC-028-04**：
  - 图片占位文字、上传按钮、代码块头部按钮不可被选中，不进入 `getSelection().toString()` 与剪贴板 `text/plain`。
  - 选区底色只引用 `var(--lyo-*)` token。
  - 跨块选区在 WebKit 中不出现整块蓝色或代码块下方异常间隙；第 6 节附 WebKit 复测记录。
  - 气泡工具栏在跨块选区下的显示规则明确且有测试。
- **AC-028-05**：`just verify` 通过；`node scripts/harness/check-specs.mjs --verify-ac F-028` 通过。

## 6. 实施记录（实施者填写）

（待填写）
