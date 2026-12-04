# Spec 031: 代码块空行光标偏高与块手柄悬停跳位（Phase E）

- **Feature**: `F-031`
- **阶段**: P3（Opus 5.5 主控诊断与设计 / GPT-6.2 Sol 实施）
- **状态**: 已完成
- **依赖**: F-028（与 F-030 并行；两者都修改 `editor.css` 与 `codeBlockView.ts` 时，以后合并者负责解决冲突）

## 1. 背景与根因（主控已复现）

用户 2026-12-04 在 macOS 正式包中反馈两个问题：

1. 代码块中按 Enter 换行后，光标位置偏高，并且与文字没有垂直居中对齐。
2. 块左侧的「+ / ⋮⋮」手柄位置不稳定。鼠标在图片块上时，手柄显示在当前块。鼠标平移到手柄与块之间、手柄下方的空白区域时，手柄会跳到上方另一个块。截图中跳到了引用块，也就是文本光标所在的块。

主控用 Playwright WebKit 和诊断页复现了这两个问题。脚本位于 `/tmp/lyo-diag/f031/`：

- `hover.cjs`：手柄悬停扫描
- `measure*.cjs`：光标像素测量，对比截图中光标显示与隐藏的差异
- `coords.cjs`：`coordsAtPos` 取值

诊断页构建在一次性 worktree `/tmp/lyo-diag/wt` 中，端口为 14702。

### 1.1 代码块空行光标偏高

- **触发条件**：光标位于由连续换行构成的空行上。
  - 包括 Enter 后的新末行，即文本 `…\n` 加 ProseMirror 的 trailing `<br>`。
  - 也包括中间空行，即文本 `…\n\n…`。
- **测得结果**：
  - WebKit 绘制的原生光标高度等于整个行高 22px。
  - 光标被画在行盒上方，向上偏移半个行距。
  - 光标中心比文字中心高约 (line-height − 字形高) / 2 ≈ 4–4.5px。
- **对照组**：
  - 有文字的行，光标高 15px，与字形对齐。
  - 完全空的代码块（只有 `<br>`）正常。
  - 普通段落正常。
- **影响因素**：
  - 偏移量随行高线性变化：line-height 15 时偏移为 0，22 时为 −4.5，30 时为 −8。
  - 改变 `code` 的 display（block、inline-block、flow-root、inline-grid）、`white-space`、字体、`br` 的 display，都无法消除偏移。
  - 在空行插入零宽 widget（span、zwsp、img）的结果不稳定：会改变 WebKit 的选区落点，还可能多出一行，并且可能影响输入法。**不采用此方案。**
- **可用依据**：`view.coordsAtPos(pos, 1)` 在空行上返回正确的字形盒。
  - 中间空行返回 136–151，与相邻行间隔正好 22px。
  - 末行 trailing 返回 158–173。
- **结论**：这是 WebKit 在 `pre` 中为「换行符形成的空行」绘制光标的缺陷。CSS 无法修复，需要在空行上自绘光标。

### 1.2 块手柄悬停跳位

- `LyoEditor.tsx` 的 `handlePointerMove`（约第 2285 行）只在 `event.target.closest(".ProseMirror > *")` 命中顶层块时更新 `hoverHandle`。
- `onPointerLeave` 挂在 `.lyo-editor__shell` 上，离开就把 `hoverHandle` 清空。
- 手柄 `.lyo-gutter` 绝对定位在 shell 左侧之外（`blockHandle.ts` 中为 `editorRect.left − 48 − 8`）。手柄按钮之间、按钮下方，以及手柄到块左缘之间的区域，都不属于 shell，也不属于任何块。
- 因此鼠标从块平移到这些区域时，会触发 `pointerleave` 并清空 `hoverHandle`。`handlePosition` 随即回退为 `blockHandlePosition(view, selection.from)`，即文本光标所在块。截图中光标在引用块，手柄就跳到了引用块。
- 实测记录：鼠标在图片块（y 145–216）上时手柄在 145。移到块左侧 x−5…−70、y 180 处时，手柄跳到 490，即光标所在段落。
- 块与块之间的竖向间隙（target 为 `.ProseMirror`）会提前 return，沿用旧位置。这一处不跳，但行为依赖事件顺序，也不稳定。

## 2. 非目标

- 不改 doc-schema、Rust、代码块的数据结构与高亮逻辑。
- 不改段落、标题等非代码块的光标。
- 不改手柄菜单的功能与样式，只改命中与定位逻辑。
- 不改 F-030 负责的输入法上屏与结构重同步逻辑。

## 3. 设计

### 3.1 代码块空行自绘光标

- **判定条件**（基于 PM state）：以下全部满足时，称为「代码空行光标」。
  - 选区为空，`$head.parent` 是 `code_block`，代码块文本非空。
  - head 前一个字符是 `\n` 或位于块首。
  - head 后一个字符是 `\n` 或位于块尾。
  - 视图有焦点，且不在输入法组合中。
- **隐藏原生光标**：仅在上述条件成立时，给该代码块加节点装饰属性，例如 `data-caret-overlay`。CSS 对其中的 `pre` 设置 `caret-color: transparent`。条件不成立时立即移除，其余情况保持原生光标。
- **绘制自制光标**：
  - 在可编辑 DOM 之外的 React 覆盖层中绘制，位置与 `.lyo-gutter` 和气泡工具栏同级。**不得**向 contentDOM 插入 widget，以免影响选区和输入法。
  - 坐标取 `view.coordsAtPos(head, 1)`：`left` 为 x，`top`/`bottom` 为字形盒。
  - 颜色、宽度、闪烁周期使用 token。如缺少相关 token，在 `design-tokens` 中按规范新增，例如 `--lyo-caret-width`。
  - 闪烁规则：选区变化时重置为常亮，之后再闪烁。遵循 `prefers-reduced-motion`，此时不闪烁。
- **重新计算位置**：在 selection、文档内容、滚动、窗口尺寸、字体加载、`data-wrap` 切换后重新计算。可复用 `floating.ts` 中的 `watchFloating`。
- **生命周期**：失焦、只读、开始组合（`compositionstart`）、跨块或非空选区时，隐藏自绘光标并恢复原生光标。组合期间不得改动 contentDOM 内的 DOM。
- **可选的改进**：可以让所有代码行统一使用自绘光标，使光标高度一致（有字行的原生光标也是 15px，本来就一致，因此不要求）。若这样做，须在第 6 节说明理由。

### 3.2 块手柄稳定命中

- **扩大命中区**：命中区为水平带，横向从手柄列左缘到编辑区右缘，纵向为编辑区内容高度。实现方式由实施者选择：
  - 在 shell 上扩展一个透明的命中层，例如左侧的伪元素或 padding 区，但不得改变正文布局；或者
  - 把 `pointermove` / `pointerleave` 挂到包含手柄列的容器上；或者
  - 用 document 级 `pointermove`，再按坐标判断是否在命中区内。
- **按纵坐标定块**：
  - 鼠标在命中区内任意 x 位置时，用 clientY 选出所在的顶层块。
  - 块与块之间的间隙按中线分给上下两个块。
  - 第一个块以上、最后一个块以下的区域，就近归属。
  - 不依赖 `event.target`。
- **手柄纵向位置**：与现有规则一致，即首行文本行盒，原子块或 NodeView 取块顶。
- **离开命中区时的回退**：
  - 只有离开整个命中区才回退。回退前等待一个宽限期（建议 150–250ms，用 token 或常量，在第 6 节记录）。宽限期内回到命中区，则不发生回退。
  - 回退行为保持现状，即显示到选区所在块。
  - 在命中区内的块、手柄列、间隙之间移动时，手柄只能在目标块之间切换，**不得**回退到选区块。
- **菜单状态**：手柄菜单打开期间，位置保持冻结（与现状一致）。
- **适用范围**：滚动、只读、输入法组合与斜杠菜单打开时，现有的隐藏规则不变。

### 3.3 测试

- **Vitest（jsdom）**：
  - 判定「代码空行光标」的纯函数（末行、中间空行、块首空行、非空行、非代码块、组合中），以及节点装饰属性的增删。
  - 按纵坐标定块的纯函数：给定块的矩形列表和 y，输出块序号，覆盖间隙中线、首块以上、末块以下。
- **WebKit 实测**（Playwright WebKit 即可，主控的脚本可直接改用）：
  - 光标：末行 Enter 后、中间空行、块首空行，自绘光标中心与相邻行字形中心的偏差 ≤ 1px，高度与有字行的光标一致（±1px）。原生光标不可见。输入字符后切换回原生光标，没有双光标。
  - 手柄：沿主控 `hover.cjs` 的扫描路径，即块内到块左侧 −5/−20/−40/−70 px，以及块间竖向扫描，手柄只在目标块之间切换，不出现选区块回退。离开编辑区并超过宽限期后，才回退。
- **WKWebView 实测**（推荐）：用 `/tmp/lyo-diag/harness/README.txt` 的系统 WKWebView 方式，确认中文输入法在代码空行组合、上屏时，自绘光标隐藏和恢复正确，不打断组合。

## 4. 文件边界

- `packages/editor/src/LyoEditor.tsx`（覆盖层光标、手柄命中逻辑）
- `packages/editor/src/blockHandle.ts`
- `packages/editor/src/codeBlockView.ts`（仅在节点装饰属性需要透传时修改）
- `packages/editor/src/editor.css`（只能引用 `var(--lyo-*)`）
- `packages/design-tokens`（仅在缺少光标相关 token 时按规范新增）
- 新增的编辑器辅助模块，例如 `codeCaret.ts`
- `tests/editor.test.ts` 或新增测试文件
- 本 spec 第 6 节

## 5. 验收标准

- **AC-031-01**：代码块空行光标对齐。
  - 在 Enter 产生的新末行、中间空行、块首空行上，可见光标与相邻行字形的垂直中心偏差 ≤ 1px，高度与有字行的光标一致（±1px）。
  - 不出现双光标。
  - 有字行、普通段落、空代码块的光标行为不变。
- **AC-031-02**：自绘光标生命周期正确。
  - 失焦、只读、非空选区、离开空行时，自绘光标隐藏，原生光标恢复。
  - 输入法组合期间，自绘光标隐藏，contentDOM 不被改动。
  - 滚动、窗口尺寸变化、自动换行切换后，位置正确。
  - 遵循 reduced-motion。
  - 样式只使用 token。
- **AC-031-03**：手柄命中稳定。
  - 鼠标在块、手柄列（含按钮间和按钮下方）、块与手柄之间、块间竖向间隙内移动时，手柄始终对应纵坐标所在的顶层块，不回退到文本光标所在块。
  - 离开整个命中区并超过宽限期后，才回退到现有行为。
  - 手柄菜单打开时，位置冻结。
- **AC-031-04**：
  - Vitest 覆盖 3.3 节列出的纯函数。
  - 第 6 节记录 WebKit 实测数据（光标偏差数值、手柄扫描结果）。
  - F-024 键位矩阵、F-028 选区与剪贴板测试仍然通过。
- **AC-031-05**：`just check`、`just verify` 和 `node scripts/harness/check-specs.mjs --verify-ac F-031` 全部通过。

## 6. 实施记录（实施者填写）

**AC-031-01**　Playwright WebKit 以 DPR 2 对比光标显示与隐藏截图。Enter 新末行、中间空行、块首空行的光标分别覆盖视口 y=158–173、136–151、114–129 px，高度均为 15 px，与有字代码行的原生光标等高。逐行输入字符取得该行的字形盒，三类空行的中心偏差均为 0 px。隐藏覆盖层后像素差分为零，输入字符后恢复原生绘制。有字行、普通段落、完全空的代码块均使用原生光标。注入 F-030 的 `display: block` 后复测结果一致。证据见 `/tmp/lyo-f031-evidence/caret-final.log` 及配套 PNG。

**AC-031-02**　挂载测试覆盖失焦、只读和非折叠选区切换。WebKit 中滚动 60 px 后光标 y 从 166 移至 106，回到原位并开启换行后移至 232，缩窄窗口后移至 364。各步覆盖层位置与 `coordsAtPos(head, 1)` 一致。字体加载事件触发重测，减少动态效果时保持常亮，普通模式改变选区时从亮态开始闪烁。宽度 1 px、周期 1 s 来自设计 token。系统 WKWebView 测试窗在后台，诊断脚本固定 `document.hasFocus()` 为真，并用 AppKit `setMarkedText` / `insertText` 驱动原生组合。组合开始即恢复原生光标，保持 `<code>` 节点身份，上屏 `测试` 后 DOM 与 PM 文本一致，再按 Enter 恢复自绘。原生拼音候选窗的视觉效果待正式包实机复验。证据见 `/tmp/lyo-f031-evidence/interaction-final.log`、`/tmp/lyo-f031-evidence/wk-final.log`。

**AC-031-03**　图片块 y=144.5–216.5 px，上、中、下三行从块内扫到 x 偏移 −5、−20、−40、−55 px，手柄均保持在 y=144.5。x=−70 px 位于手柄列左缘（−56 px）以外，短暂掠过或在宽限期内返回时依然保持，停留实测 201 ms 后回到选区首行 y=42.23。块间中线两侧共验证 10 个点，例如第一张图下方 y=218 归第一张、y=221 归第二张。菜单打开后，跨至下一块并等待 230 ms，手柄仍在原块。证据见 `/tmp/lyo-f031-evidence/interaction-final.log` 和 `/tmp/lyo-f031-evidence/hover-initial.log`。

**AC-031-04**　Vitest 新增三项用例，覆盖换行空行判定、节点装饰与覆盖层增删、块间中线归属。29 项编辑器定向测试通过，包含键位矩阵、F-024 容器键位和 F-028 跨块选区与剪贴板回归。证据见 `/tmp/lyo-f031-evidence/editor-regressions.log`。

**AC-031-05**　`just check` 和 `node scripts/harness/check-specs.mjs --verify-ac F-031` 在实施 worktree 通过。由于 `doctor` 只检查目录形式的 `.git/hooks`，用相同源码和实际共享 hooks 在临时目录以 `VITEST_MAX_FORKS=1 NEXTEST_TEST_THREADS=1 just verify` 复跑，以减少 B-8 已知的负载抖动。237 项 Vitest、80 项 Rust 测试、5 项同步 fuzz、10 项 harness 检查和 Vite 构建均通过。证据见 `/tmp/lyo-f031-evidence/check.log`、`/tmp/lyo-f031-evidence/spec-check.log`、`/tmp/lyo-f031-evidence/verify-final.log`。
