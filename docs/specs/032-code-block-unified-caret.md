# Spec 032: 代码块统一自绘光标（Phase E）

- **Feature**: `F-032`
- **阶段**: P3（Opus 5.5 主控诊断与设计 / GPT-6.2 Sol 实施）
- **状态**: 已完成
- **依赖**: F-031（复用其 `codeCaret.ts` 覆盖层）

## 1. 背景与根因（主控已测量）

用户 2026-12-04 在 F-031 正式包中反馈「这个光标还是很丑」。截图里光标位于代码块末行 `print('a)` 行尾。

### 1.1 截图测量（dpr = 2，代码行距 44 设备像素，即 22px）

- 光标宽 4 设备像素（即 2px），高 42 设备像素（约 21px，接近整行行高）。
- 光标颜色为 `rgb(11,34,85)`，即字符串 token 的颜色。原生光标取所在高亮 span 的 `currentColor`。
- 光标纵向范围是 166–207。同一行字形墨迹范围是 183–209，光标中心比字形中心高约 9.5 设备像素，即约 4.75px。

### 1.2 结论

- 行尾前一个字符是 `)`，不满足 F-031 的空行条件，因此截图里是原生光标，不是覆盖层。
- 系统 WKWebView（macOS 27）在 `pre` 的**所有代码行**上都按整行高绘制原生光标，并上移约半个行距。F-031 只覆盖了空行。
- F-031 用 Playwright 自带的 WebKit 测量，有字行光标是 15px。该版本与系统 WebKit 行为不同，所以没测出这个问题。**本 Feature 的验证必须在系统 WKWebView 中完成。**
- 系统 WKWebView 中 `view.coordsAtPos(head)` 在有字行返回 15px 字形盒（主控实测 top 158、bottom 173），可直接作为自绘依据。
- 原生光标还会随语法 token 变色，与正文段落的光标不一致，这也是「丑」的一部分。

## 2. 非目标

- 不改正文段落、标题、表格等非代码块的光标。
- 不改代码字体栈。字体回落问题记入 backlog B-10。
- 输入法组合期间仍使用原生光标，沿用 F-031 的行为。

## 3. 设计

在 F-031 覆盖层的基础上，把触发条件从「代码空行」放宽为「代码块内任意折叠光标」。

### 3.1 触发条件

以下条件全部满足时，隐藏原生光标（`caret-color: transparent`）并显示自绘光标：

- 视图聚焦且可编辑；
- 不在组合输入中；
- 选区是空的 `TextSelection`；
- `$head.parent` 是 `code_block`。

空代码块也包含在内。若 `coordsAtPos` 返回的高度不合理（≤ 0 或大于行高），则回退原生光标。

### 3.2 定位

- 行首（`parentOffset === 0` 或前一字符为 `\n`）用 `coordsAtPos(head, 1)`，其余位置用 `coordsAtPos(head, -1)`。
- `data-wrap="true"` 软换行边界处，自绘光标必须落在下一个输入字符将出现的那一视觉行上。如两个 side 不一致，以 DOM 选区的折叠 Range 判定视觉行。
- `left` 与 `top` 按 `1 / devicePixelRatio` 对齐，避免模糊。

### 3.3 外观

- 宽度与原生正文光标一致：系统 WebKit 原生宽 2px，因此 `motion.caret.width`（或现有 caret token）改为 2px。
- 颜色固定为 `var(--lyo-fg-primary)`，不随语法高亮变色。
- 高度取字形盒（约 15px），垂直中心与同行字形中心偏差 ≤ 1px。

### 3.4 闪烁

- 光标位置变化或文档变化时立即实心显示。
- 停止输入或移动约 500ms 后，再恢复闪烁，与 macOS 原生行为一致。
- 实现上可以重启 CSS 动画（给 animation 加 delay，并在每次移动时重置）。
- 遵循 reduced-motion：不闪烁、常亮。

### 3.5 其他

- 节点装饰与 `caret-color: transparent` 的作用范围保持在当前代码块。
- 不向 contentDOM 插入任何节点。
- 失焦、只读、非空选区、离开代码块时，覆盖层隐藏，原生光标恢复。

## 4. 文件边界

- `packages/editor/src/codeCaret.ts`：放宽条件、side 选择、像素对齐、闪烁重置；函数可重命名。
- `packages/editor/src/LyoEditor.tsx`：仅做与上述改动相关的接线调整。
- `packages/editor/src/editor.css`：覆盖层闪烁与延迟规则。
- `packages/design-tokens/tokens.json` 及生成物：caret 宽度、闪烁延迟 token。改动需通过 `just tokens` 或现有生成命令完成。
- `tests/editor.test.ts`：纯函数与条件判定的单测。
- 本 spec 第 6 节。

## 5. 验收标准

- **AC-032-01**：代码块内任意折叠光标都使用自绘光标。
  - 场景包括有字行的行首、行中、行尾，块末行尾，空行，空代码块，以及自动换行的软换行边界。
  - 每个场景下，系统 WKWebView 中 `pre` 的计算 `caret-color` 为 `transparent`。
  - 覆盖层高度为字形盒（±1px），与同行字形垂直中心偏差 ≤ 1px。
  - 宽 2px，颜色为 `--lyo-fg-primary` 的计算值。
- **AC-032-02**：光标移动或输入时立即实心，停止约 500ms 后再闪烁。
  - 连续输入期间覆盖层始终可见。
  - 遵循 reduced-motion。
- **AC-032-03**：生命周期保持 F-031 的行为，并继续通过 F-031 的回归。
  - 失焦、只读、非空选区、离开代码块、组合输入时，原生光标恢复。
  - 滚动、缩放、自动换行切换后位置正确。
  - 段落光标不受影响。
  - F-024 键位矩阵与 F-028 选区、剪贴板回归仍然通过。
- **AC-032-04**：第 6 节记录 AC-032-01 各场景的数值，并说明如何取证。
  - 测量必须在**系统 WKWebView** 中进行，不能只用 Playwright WebKit。
  - 系统 WKWebView 的 `takeSnapshot` 不含原生光标，但包含覆盖层 DOM，因此可用它测量覆盖层。
  - 原生光标是否隐藏，以计算后的 `caret-color` 为准。
- **AC-032-05**：`just check`、`just verify` 和 `node scripts/harness/check-specs.mjs --verify-ac F-032` 全部通过。

## 6. 实施记录（实施者填写）

**AC-032-01、AC-032-04**　macOS 27.0.1 系统 WKWebView，DPR 2。每个场景的 `pre` 和 `code` 计算光标颜色均为 `rgba(0, 0, 0, 0)`。覆盖层尺寸均为 2 × 15 CSS px，显示与隐藏两张 `takeSnapshot` 的像素差分均为 4 × 30 设备像素，颜色均为 `rgb(31, 35, 41)`，与当时的 `--lyo-fg-primary` 相同。

| 场景 | 覆盖层 x（px） | 覆盖层 y 范围（px） | 字形盒 y 范围（px） | 中心偏差（px） |
| --- | ---: | ---: | ---: | ---: |
| 有字行行首（换行符后） | 97 | 155.50–170.50 | 155.34–170.34 | +0.16 |
| 有字行行中 | 121 | 155.50–170.50 | 155.34–170.34 | +0.16 |
| 有字行行尾（换行符前） | 159.5 | 155.50–170.50 | 155.34–170.34 | +0.16 |
| 块末行尾 | 167 | 199.50–214.50 | 199.34–214.34 | +0.16 |
| 中间空行 | 97 | 177.50–192.50 | 177.34–192.34 | +0.16 |
| 空代码块 | 97 | 133.50–148.50 | 133.34–148.34 | +0.16 |
| 软换行边界 | 97 | 155.50–170.50 | 155.34–170.34 | +0.16 |

取证用 AppKit 诊断窗口加载 Vite 构建的真实编辑器，在背景运行时用测试脚本模拟文档聚焦。覆盖层坐标由 `getBoundingClientRect()` 读取，像素数据由同一场景的显示和隐藏快照差分取得。快照包含覆盖层，原生光标的隐藏状态单独用计算后的 `caret-color` 验证。非空行按规格取 `coordsAtPos` 的字形盒。两种空行在原位置用 AppKit 输入 `x` 后取同一行的字形盒。软换行边界的两个 side 分别落在 y=133.34 和 155.34 px，折叠 DOM Range 选择后一行，随后输入的 `X` 也位于该行。脚本、原始数据及 PNG 位于 `/tmp/lyo-caret/`，汇总见 `f032-measurements.log`。

**AC-032-02**　系统 WKWebView 前台执行时，动画时间 450 ms 实测为实心，551 ms 已进入暗相。移动后 12 ms 恢复实心，间隔约 127 ms 的六次 AppKit 输入中每次均恢复实心，最后一次输入后的 573 ms 进入暗相。保持选区 head 不变、修改另一段落后 39 ms 恢复实心。用该 WKWebView 的 Web Inspector 覆盖减少动态效果偏好后，媒体查询为真，动画为 `none`，相隔 837 ms 的两次采样均为实心。证据见 `/tmp/lyo-caret/f032-wk-final.log` 和 `/tmp/lyo-caret/f032-reduced-final.log`。

**AC-032-03**　失焦、只读、非空选区、正文选区和 AppKit 标记文本阶段均隐藏覆盖层，并恢复计算后的原生光标颜色。AppKit 提交「测试」后覆盖层恢复，组合前后为同一 `code` 元素。模拟 30 px 的异常测量时恢复原生光标。垂直滚动 60 px、横向滚动 200 px，覆盖层跟随相同距离。切换自动换行时 y=155.5 → 133.5 → 155.5 px。WKWebView 页面缩放至 125% 时，DPR 为 2.5，覆盖层位置为 (237.6, 155.6) px，高度 14.6 px，与缩放后的字形盒等高，中心偏差 +0.15 px。34 项定向测试通过，覆盖 F-031、F-030、F-024、F-028 和键位矩阵。证据见 `/tmp/lyo-caret/f032-wk-final.log` 和 `/tmp/lyo-caret/editor-regressions.log`。原生输入法候选窗外观尚未在正式包中复验。

**AC-032-05**　`just check`、`just verify` 和 `node scripts/harness/check-specs.mjs --verify-ac F-032` 均通过。全量门禁包含 242 项 Vitest、80 项 Rust 测试、5 项同步 Fuzz、10 项 harness 检查及 Vite 构建。日志位于 `/tmp/lyo-f032-check.log`、`/tmp/lyo-f032-verify.log` 和 `/tmp/lyo-f032-spec-check.log`。
