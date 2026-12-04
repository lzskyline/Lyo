# Spec 037: 块手柄与浮层垂直对齐（行盒居中）

- **Feature**: `F-037`
- **阶段**: P3（主控诊断 / GPT-6.2 Sol 实施）
- **状态**: ready
- **依赖**: F-034（手柄 transform 定位）、F-032（`coordsAtPos` 返回字形盒的实测结论）

## 1. 背景与根因（主控已推导并实测确认）

用户 2026-12-04 反馈：「左边跟实际行没有垂直对齐」——块手柄（`+` / `⋮⋮`）相对所在行的文字整体**偏下约 6.5px**。

### 1.1 几何推导

| 量 | 值 | 来源 |
|---|---|---|
| 正文行盒 | `15px × 1.7` = **25.5px** | `typography.body_size` × `line_height` |
| `coordsAtPos` 返回的盒 | **15px**（字形盒，非行盒） | F-031 / F-032 已在系统 WKWebView 实测 |
| 字形盒顶距行盒顶 | `(25.5 − 15) / 2` = **5.25px** | 居中关系 |
| 手柄按钮高 | **28px** | `--lyo-size-control`（`.lyo-gutter button` 的 `min-block-size`） |
| 图标 | 16px，按钮内 `place-items: center` 居中 | `.lyo-editor__shell .lyo-gutter button` |

现状 `gutterPosition`（`packages/editor/src/blockHandle.ts` 第 106 行）：

```js
const top = rect.top - (shellRect?.top ?? 0);
```

**手柄顶边 = 字形盒顶边（顶对齐）**。因此：

- 图标中心 = `glyph_top + 28/2` = `glyph_top + 14`
- 文字中心 = `glyph_top + 15/2` = `glyph_top + 7.5`
- **偏差 = 14 − 7.5 = 6.5px 偏下** ← 与用户截图一致

### 1.2 修正公式

手柄应**在行盒上垂直居中**，而不是顶对齐：

```
top = rect.top + rect.height / 2 − gutterHeight / 2
    = glyph_top + 7.5 − 14
    = glyph_top − 6.5
```

此时图标中心 = `glyph_top − 6.5 + 14` = `glyph_top + 7.5` = **文字中心** ✓

`gutterHeight` 必须取 `--lyo-size-control`（28px），**不得硬编码**；建议在 `blockHandle.ts` 顶部像 `gutterWidth` / `gutterGap` 一样从 `tokens` 读取。

### 1.3 必须区分「行矩形」与「块矩形」

居中只适用于**行矩形**（来自 `coordsAtPos`）。对**块矩形**（原子块 / NodeView 的整体 `getBoundingClientRect`）居中会把手柄放到图片 / 代码块 / 图表的中间，是错的。

当前三处调用：

| 函数 | 传入的 rect | 应如何处理 |
|---|---|---|
| `blockHandlePosition`（第 65 行） | `firstLineRect(view, pos)` → **行矩形** | 居中 |
| `hoveredBlockHandlePosition`（第 73 行） | 有 `textStart` 时用 `firstLineRect` → **行矩形**；否则 `block.getBoundingClientRect()` → **块矩形** | 行矩形居中；块矩形保持顶对齐 |
| `listItemHandlePosition`（第 171 行） | `firstBlock.getBoundingClientRect()` → **整块矩形**（多行段落时是整段） | **需修正**：改为取该列表项**首行**的行矩形再居中 |

`listItemHandlePosition` 目前用首个块的**整体** `getBoundingClientRect()`，多行段落时会取到整段高度。必须改为 `firstLineRect(view, <首行文本起点>)`（参照 `hoveredBlockHandlePosition` 里 `textStart` 的求法），否则居中会落到段落中间。

**要求**：给 `gutterPosition` 增加一个明确标识（布尔参数或判别），区分行矩形与块矩形；`BlockHandleHit.height` 继续保留 rect 自身高度（`setHoverHandle` 的去重比较依赖它）。

### 1.4 空段落 / 占位符场景（主控已实测，结论修正）

主控在 §1 推测「WebKit 对空文本块可能返回 0 高度盒，居中公式会退化为顶对齐导致偏上 12.75px」。**实测证明该推测不成立**，特此更正：

Playwright WebKit 27.2 实测，空段落上 `hoveredBlockHandlePosition` 使用的 `textStart = blockOffset + 1` 位置，`view.coordsAtPos` 返回的是 **21px 高的盒**（与有字行一致），盒顶距行盒顶 **2.25px**，而非 0 高度：

| 块 | 行盒顶 | 行盒中心 | coordsAtPos 顶 | 盒高 | offset | 图标中心 | 偏差 |
|---|---|---|---|---|---|---|---|
| 空段落 #1 | 40 | 52.75 | 42.25 | 21 | −3.50 | 52.75 | **0.00px** |
| 有字段落 | 75.5 | 88.25 | 77.73 | 21 | −3.50 | 88.23 | −0.02px |
| 空段落 #2 | 111 | 123.75 | 113.25 | 21 | −3.50 | 123.75 | **0.00px** |

主控另在 9 个空段落场景（顶层 ×2、列表项内、嵌套列表项内、引用内、提示框内、折叠块内、表格单元格内、对照有字行）实测实际手柄图标中心与行盒中心的偏差，**全部为 0 px**（表格单元格因 22px 行高为 +0.01px）。

因此实现中的 `kind === "line" && height > 0 ? (height - gutterHeight) / 2 : 0` 是**正确的安全兜底**：`height > 0` 分支在真实文本块上始终命中，零高度分支仅作为防御性回退，无需改为「回退到 25.5px 行盒高度」。

> 早前主控用 `view.posAtDOM(el, 0) + 1` 探查得到 0 高度盒，那是**探针位置取错**（落在下一块），不是真实代码路径，已作废。

**仍然有效的结论**：空段落属于 AC-037-01「任意文本行」的范畴，实测必须覆盖，不得只测有字行。

### 1.5 同类问题排查（用户要求「避免有这种问题」）

`packages/editor/src/floating.ts` 的 `safeCoords` 同样基于 `view.coordsAtPos`，以下浮层都用它定位，需逐一确认是否存在同类垂直错位：

- 选区悬浮 Pill（`.lyo-pill`）
- 表格工具栏（`.lyo-table-bar`）
- 斜杠菜单（`.lyo-slash`）
- 页面引用菜单（mention）
- 代码块自绘光标（`codeCaret.ts`，F-031/F-032）

**要求**：逐项给出结论。Pill / 表格栏 / 斜杠菜单这类「以锚点上/下为基准」的浮层，若其锚点为字形盒，需确认视觉上是否与文字对齐（例如 Pill 与选中文字是否同一水平带）；若存在错位，按同样思路修正。**不得**为此改动 F-031 / F-032 已验收的自绘光标对齐逻辑，除非确认有回归并在 §5 说明。

## 2. 非目标

- 不改 doc-schema、Rust、IPC、同步协议。
- 不改 F-034 已验收的手柄过渡、滚动跟随、嵌套命中语义（只改垂直偏移）。
- 不改 F-031 / F-032 的自绘光标逻辑（除非 §5 说明回归与理由）。
- 不改 F-036 已验收的引导线与列表语义。
- 不改手柄的水平位置计算。

## 3. 文件边界

- `packages/editor/src/blockHandle.ts`（居中计算、行/块矩形区分、`listItemHandlePosition` 首行修正）
- `packages/editor/src/floating.ts`（仅在 §1.4 确认存在错位时修改）
- `packages/editor/src/LyoEditor.tsx`（仅在需要时调整调用）
- `packages/design-tokens/tokens.json`（如需新 token，**只做加法**）+ `just gen-tokens`
- `tests/editor.test.ts`（新增用例；**不得删改既有断言**）
- 本 spec 第 5 节

## 4. 验收标准

- **AC-037-01**：手柄与行文字垂直居中对齐。
  - 悬停任意文本行（段落、标题、列表项、引用 / 提示框 / 折叠块内段落、表格单元格内段落）时，手柄图标的垂直中心与该行文字的垂直中心偏差 **≤ 1px**。
  - 顶层块与嵌套列表项一致。
  - §5 记录实测偏差（修正前 6.5px → 修正后 X px）。
- **AC-037-02**：块矩形不当居中。
  - 悬停原子块 / NodeView（图片、代码块、图表、附件、分隔线）时，手柄保持在该块**顶部**对齐，不落到块中间。
  - 多行段落、多个列表项时手柄始终对齐**首行**，不落到整段 / 整块中间。
- **AC-037-03**：同类浮层排查闭环。
  - §1.4 列出的 5 类浮层逐项给出结论（已修正 / 已确认无错位 + 依据）。
  - F-031 / F-032 自绘光标对齐无回归。
- **AC-037-04**：回归与门禁。
  - F-024 键位矩阵、F-028 选区与剪贴板、F-031 / F-032 光标、F-034 手柄与列表、F-035 视觉批次、F-036 列表交互测试全部通过。
  - `just check`、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-037` 全部通过。
  - §5 记录实测数据并附截图。

## 5. 实施记录（实施者填写）

**AC-037-01** · 手柄以 `--lyo-size-control` 作为按钮高度，行锚点使用 `(bottom - top - gutterHeight) / 2` 计算偏移。ProseMirror 可能返回仅含四条边的普通对象，因此高度取自上下边差。悬停引用、提示框、折叠块或表格正文时，取命中段落首行的坐标，块操作继续以外层容器为目标。

Playwright WebKit 27.2 以 1050 × 830 视口、2× 设备像素比加载同一套编辑器样式、token 和文档，分别运行修正前后的 Vite 构建。以两个 SVG 的包围盒中心减去首字符 DOM Range 的包围盒中心计算偏差，正数表示手柄偏下。中文正文的 `coordsAtPos` 高度为 21 px，按钮高度为 28 px，实测 **+3.5 px → 0 px**。§1 所用的 15 px 字形盒在单元测试中验证为 **+6.5 px → 0 px**。本轮像素实测使用 Playwright WebKit。 [修正前截图](/tmp/lyo-f037-evidence/before-paragraph.png) · [修正后截图](/tmp/lyo-f037-evidence/after-paragraph.png)

| 样本 | 修正前偏差（px） | 修正后偏差（px） |
|---|---:|---:|
| 正文、四行段落 | +3.5 | 0 |
| 一级标题 | −4.195 | 0 |
| 顶层列表项、嵌套列表项、待办 | +1.266 | 0 |
| 引用第二段 | −28 | 0 |
| 提示框第二段 | −42.234 | 0 |
| 折叠块第二段 | −55.734 | 0 |
| 表头 | +4.203 | 0 |
| 表格第二行 | −34.781 | 0 |

**AC-037-02** · 悬停图片、代码块、图表、附件、分隔线时，手柄顶边与块顶边的差值均为 0 px。悬停四行段落、四行父列表项及四行嵌套列表项的末行，两个手柄图标仍与各自首行中心重合。切换到顶层或嵌套的第二个列表项后，手柄与第二项首行中心重合。回归用例覆盖段落、同级列表项、分隔线和代码 NodeView。 [嵌套列表截图](/tmp/lyo-f037-evidence/after-nested.png) · [表格截图](/tmp/lyo-f037-evidence/after-table.png)

**AC-037-03** · 五类浮层使用各自的锚点，与手柄所需的同排居中不同。WebKit 测量结果如下。

| 浮层 | 定位与测量结论 |
|---|---|
| 选区 Pill | 以首行选区的 DOM Range 为锚，测得 Pill 底边距选区上边 6 px，符合上方放置约定。 |
| 表格工具栏 | 以整表边框为锚，测得工具栏底边距表格上边 6 px，符合表格级操作约定。 |
| 斜杠菜单 | 以触发词末端为锚，测得菜单顶边距文字锚点底边 6 px，无重叠。 |
| 页面引用菜单 | 使用同一菜单定位器，测得下方间距 6 px，页面查询结果正常显示。 |
| 代码块自绘光标 | 有字行和空行修正前后的测量值一致。横坐标偏差为 0 px，纵坐标和高度偏差均小于 0.02 px。F-031 和 F-032 回归通过。 |

**AC-037-04** · `just check`、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-037` 均以退出码 0 完成。全量门禁通过 304 项 Vitest、81 项 Rust 测试、5 项同步 fuzz、10 项 harness 检查及 Vite 构建，覆盖 F-024、F-028、F-031、F-032、F-034、F-035、F-036。新增 4 项 F-037 测试。F-034 的 3 处几何 mock 提供与按钮等高的锚点以隔离居中偏移，原断言全部保留。 [WebKit 数值](/tmp/lyo-f037-evidence/webkit.log) · [check](/tmp/lyo-f037-evidence/check.log) · [verify](/tmp/lyo-f037-evidence/verify.log) · [AC 检查](/tmp/lyo-f037-evidence/spec-check.log)
