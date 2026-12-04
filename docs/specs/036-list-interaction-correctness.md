# Spec 036: 列表交互正确性（Tab 反缩进焦点逃逸、斜杠插入格式、引导线对齐）

- **Feature**: `F-036`
- **阶段**: P3（主控诊断 / GPT-6.2 Sol 实施）
- **状态**: ready
- **依赖**: F-034（列表缩进与引导线）、F-024（容器键位矩阵）

## 1. 背景与根因（主控已定位）

用户 2026-12-04 在正式包中反馈三个问题，并要求「整体检查避免这类问题，外观细节不能比 wolai 差」。

### 1.1 Shift-Tab 不能反缩进，反而触发浏览器焦点遍历（严重）

**这是键盘陷阱，直接破坏沉浸式体验。**

`packages/editor/src/keymap.ts`：

1. `listIndent(state, tr, reverse)` 在**无法缩进时仍返回 `true`（声称已处理）但不修改 `tr`**：
   - `reverse`（Shift-Tab）分支：`if (listDepth < 3) return true;`（第 656 行）。`listDepth = itemDepth - 1`，顶层列表为 `1`、容器内列表为 `2`，**都 `< 3`**。→ 顶层列表项按 Shift-Tab 根本不会反缩进。
   - `reverse` 分支还有：`if (outerItem.type !== item.type || outerList.type !== list.type) return true;`（第 659 行）。
   - 正向（Tab）分支：`const previous = listItems[index - 1]; if (!previous) return true;`（第 693 行）→ **列表首项按 Tab 也不缩进**。
2. `runKeyAction` 结尾（第 819 行）：`if (handled && (tr.docChanged || tr.selectionSet)) onTransaction?.(tr);` → `tr` 未变更则**不派发**。
3. `createEditorKeymap` 的 `handleKeyDown` 返回（第 881 行）：
   ```js
   return (
     dispatched ||
     (accepted &&
       (key === "Backspace"
         ? !firstParagraph
         : $from.parent.type.spec.code === true))
   );
   ```
   Tab / Shift-Tab 在**段落**里 `parent.type.spec.code` 是 `undefined` → 整个表达式 falsy → **返回 `false`**。
4. `handleKeyDown` 返回 `false` ⇒ ProseMirror **不调用 `preventDefault`** ⇒ **浏览器默认 Tab / Shift-Tab 焦点遍历生效**，焦点直接离开编辑器。

**要求**：

- **Tab 与 Shift-Tab 在编辑器内必须永远被捕获**（`handleKeyDown` 必须返回 `true`），无论当前能否缩进。这是编辑器的基本预期，飞书 / wolai / Notion 都如此。
- **Shift-Tab 必须真正反缩进到顶层**：`listDepth < 3` 的早退是错的。正确语义是逐级提升：二级列表项 → 提升为父列表的同级兄弟；顶层列表项 → 提升为普通段落（脱离列表）。参照 F-024 已有的 `liftCurrentBlock` / `promoteEmptyListItem` 语义，保持一致。
- **Tab 在列表首项**也要有确定行为：不能静默不动。推荐保持现状（首项无法缩进，因为没有前一个兄弟可挂靠），但**必须被捕获**（不丢焦点）。
- 段落（非列表、非代码块）中按 Tab / Shift-Tab：当前 `applyTab` 走 `tr.insertText(reverse ? "" : "\t")`。Shift-Tab 插入空串且 `tr` 未变更 → 同样丢焦点。要求：**捕获但不插入内容**（返回 `true`，不派发空事务）。
- **代码块内** Tab / Shift-Tab 保持现有缩进/反缩进行为不变。
- 实施者需在 §5 说明「已捕获但无动作」时如何返回 `true` 而不派发空事务（建议把 `handleKeyDown` 的返回逻辑改为对 Tab/Shift-Tab 特判，或让 `runKeyAction` 区分 `handled` 与 `changed`）。

### 1.2 列表中用 `/` 插入列表产生错误格式

`packages/editor/src/slashMenu.ts`：

- `createSlashBlock`（第 231 行）对 `bullet_list` / `ordered_list` / `task_list` 返回**整个列表节点**（`list > list_item > paragraph`）。
- `slashTransaction`（第 340 行）用 `$from.before()` / `$from.after()` 取出**当前段落**并用该列表节点替换：
  ```js
  const blockStart = $from.before();
  const blockEnd = $from.after();
  ...
  tr.replaceWith(position, end, blocks);
  ```
- 光标在 `list_item` 内的段落时，结果是 `list_item > bullet_list > list_item > paragraph`——**列表项里又套了一层列表**，格式错误（用户截图中的嵌套结构即此）。

**要求**：光标位于 `list_item` / `task_item` 内时，斜杠菜单的列表类与块类条目必须产生**结构正确**的结果：

- **列表类**（无序 / 有序 / 待办）：**转换当前列表项**为该列表类型，而不是在项内再套一层。具体地：
  - 把当前 `list_item` 替换为目标列表的项类型（`list_item` ↔ `task_item`），并按需拆分父列表以保留其余兄弟项与有序列表编号；或
  - 提升为父列表的同级兄弟并改用目标列表类型。
  - **不得**产生 `list_item > 列表` 的结构。
- **块类**（段落 / 标题 / 代码块 / 引用 / 提示框 / 折叠块 / 表格 / 图表 / 图片 / 附件 / 分隔线）：把当前列表项**提升**为父列表的同级兄弟并替换为目标块类型，父列表若因此变空则移除空列表。参照 `blockActions.ts` 的 `convertBlockTransactionAtPos`（F-034 新增）语义，保持一致。
- **顶层段落**中斜杠插入行为保持不变。
- 插入后光标落在新块的正确位置（可编辑处），且**不留空占位段落**（除非原子块需要尾随段落）。
- 斜杠菜单条目集合与分组**不变**。

### 1.3 引导线未对齐父元素序号，且离子元素太近

`packages/editor/src/editor.css`（F-034 新增）：

```css
.lyo-editor .ProseMirror :is(ul, ol) > :is(li, li[data-type="task-item"] > div)
  > :is(ul:not([data-type="task-list"]), ol) {
  margin-block: 0;
  border-inline-start: calc(var(--lyo-space-half) / 2) solid var(--lyo-border-hairline);
}
```

问题（用户截图实测）：

- 引导线画在**嵌套列表自己的左边界**，而子项标记（`list-style-position: outside`）渲染在 `padding-inline-start`（20px）区域内，因此**线与子项标记几乎贴在一起**，观感拥挤。
- 引导线位置与**父元素的序号 / 标记**不对齐，层级关系读不出来。

**要求**（对齐 wolai：引导线落在父项标记的纵向位置，子项内容与线之间留出明确呼吸空间）：

- 引导线**水平位置对齐父列表项的标记（序号 / 圆点）**，而不是嵌套列表的左边界。
- 引导线与子项标记之间留出**明确间距**（建议不小于 `--lyo-space-2` = 8px），不得贴在一起。
- 引导线纵向范围覆盖该嵌套列表的完整高度（不含父项自身首行）。
- 引导线颜色用 `var(--lyo-border-hairline)` 或更强的 `var(--lyo-border-default)`，线宽 1px（用 token）。
- 嵌套**待办列表**不加引导线（保持 F-034 行为，避免与复选框冲突）。
- 不得改变 F-034 已验收的 `list-indent` = 20px 语义与层级标记（`disc` / `circle` / `square`、`decimal` / `lower-alpha` / `lower-roman`）。
- 实施者需在 §5 记录：引导线相对父项标记的偏移、子项标记与线的间距、嵌套两层的总缩进，并附截图。

### 1.4 同类问题全面排查（用户明确要求）

主控已排查的**同类风险点**，实施者需逐项确认并修复同类缺陷：

1. **键盘焦点逃逸**：`handleKeyDown` 中所有「返回 `false` 但用户预期被编辑器捕获」的键。至少覆盖 `Tab` / `Shift-Tab` / `Escape`（在无菜单时是否应捕获）、`ArrowUp` / `ArrowDown`（块首尾）、`Home` / `End`。**要求**：凡编辑器语义下「有确定行为」的键必须捕获；仅在确实无编辑器语义时才放行给浏览器。
2. **斜杠插入的结构正确性**：除列表外，`createSlashBlock` 返回**容器类**节点（`blockquote` / `callout` / `toggle` / `table`）时，在 `list_item` / `blockquote` / `callout` / `toggle` / `table_cell` 内插入是否也会产生非法嵌套。逐项确认，**任何容器内插入都必须结构合法**。
3. **空事务派发**：`runKeyAction` 的 `handled && (tr.docChanged || tr.selectionSet)` 守卫是否在别处造成「声称处理但实际无反应且丢默认行为」。逐项确认。
4. **列表标记与引导线在各类列表组合下的表现**：无序套有序、有序套无序、待办套普通列表、普通列表套待办、两层以上嵌套。逐项确认引导线位置与标记层级正确。

## 2. 非目标

- 不改 doc-schema、Rust、IPC、同步协议。
- 不改斜杠菜单的条目集合、分组与排序。
- 不改 F-024 已验收的 Enter / Backspace 键位矩阵语义（只修 Tab / Shift-Tab）。
- 不改 F-034 已验收的 `list-indent` token 值与层级标记类型。
- 不做拖拽排序。
- 不改正文密度多档切换。

## 3. 文件边界

- `packages/editor/src/keymap.ts`（Tab / Shift-Tab 捕获与反缩进语义、焦点逃逸修复）
- `packages/editor/src/slashMenu.ts`（容器内插入的结构正确性）
- `packages/editor/src/blockActions.ts`（如需复用 / 修正 `convertBlockTransactionAtPos`）
- `packages/editor/src/editor.css`（引导线对齐与间距）
- `packages/design-tokens/tokens.json`（如需新 token，**只做加法**）+ `just gen-tokens`
- `tests/editor.test.ts`（新增用例；**不得删改既有断言**）
- 本 spec 第 5 节

## 4. 验收标准

- **AC-036-01**：Tab / Shift-Tab 永不丢焦点。
  - 编辑器内任意位置（段落、列表任意层级、列表首项、代码块、表格单元格、引用 / 提示框 / 折叠块内）按 `Tab` 与 `Shift-Tab`，焦点**始终留在编辑器内**，浏览器默认焦点遍历不触发。
  - 已捕获但无动作时（如列表首项按 Tab），编辑器内容不变且焦点不逃逸。
  - 代码块内 Tab / Shift-Tab 的缩进 / 反缩进行为不变。
- **AC-036-02**：Shift-Tab 正确逐级反缩进。
  - 二级列表项按 Shift-Tab 提升为父列表的同级兄弟，保留其余兄弟项与有序列表编号。
  - 顶层列表项按 Shift-Tab 提升为普通段落（脱离列表）。
  - 可重复按 Shift-Tab 逐级提升到顶层。
  - 三级及以上嵌套同样逐级提升。
  - 容器（引用 / 提示框 / 折叠块）内的列表反缩进语义与 F-024 一致。
- **AC-036-03**：斜杠插入结构合法。
  - 在 `list_item` / `task_item` 内用斜杠插入无序 / 有序 / 待办列表，**不产生** `list_item > 列表` 嵌套；结果为当前项转换或同级兄弟。
  - 在 `list_item` / `task_item` 内用斜杠插入段落 / 标题 / 代码块 / 引用 / 提示框 / 折叠块 / 表格 / 图表 / 图片 / 附件 / 分隔线，结果为父列表同级兄弟且父列表为空时被移除。
  - 在 `blockquote` / `callout` / `toggle` / `table_cell` 内插入同类容器节点不产生非法嵌套。
  - 顶层段落插入行为不变。
  - 插入后光标落在新块可编辑处，不留多余空段落。
- **AC-036-04**：引导线对齐父项标记且间距充足。
  - 引导线水平位置对齐父列表项的标记（序号 / 圆点）。
  - 引导线与子项标记间距 ≥ 8px（用 token）。
  - 引导线纵向覆盖嵌套列表完整高度。
  - 嵌套待办列表无引导线。
  - `list-indent` 值与层级标记类型不变。
  - §5 记录实测偏移与间距并附截图。
- **AC-036-05**：同类问题排查闭环。
  - §1.4 四类风险点逐项给出结论（已修复 / 已确认无问题 + 依据）。
  - F-024 键位矩阵、F-028 选区与剪贴板、F-031 / F-032 光标、F-034 手柄与列表、F-035 视觉批次测试全部通过。
  - `just check`、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-036` 全部通过。

## 5. 实施记录（实施者填写）

- **AC-036-01** · 编辑区用 `handleKeyDown` 捕获 Tab 与 Shift+Tab。列表首项、普通段落、表格单元格和已经无缩进的代码行均可消费键位，`runKeyAction` 只派发文档或选区发生变化的事务。折叠标题、图表源码及输入法组合期间经 DOM 事件补捕获。jsdom 覆盖段落、列表首项及第二、三层、代码、表头与表格单元格、引用、提示框、折叠标题和正文。Playwright WebKit 在应用内用真实键盘复验焦点、有序项缩进和逐级反缩进。
- **AC-036-02** · 同类或混合列表复用 F-024 的逐级提升规则。顶层项解包为段落或保留项内后续块。嵌套有序列表的前段保留 `order`，后段按原索引设置 `order` 并随提升项移动。测试从三级经待办、有序列表提升至段落，检查兄弟项、编号、待办状态、选区和段落内标记。另覆盖引用、提示框和折叠块内的有序列表。
- **AC-036-03** · 列表类命令在当前层转换项类型或直接清除同类命令触发词。块类命令拆分父列表，移至同级，保留当前项中其他文本、子列表和容器属性。引用、提示框和折叠块允许嵌入这四种容器，表头及普通单元格允许引用、提示框、折叠块。单元格中再次插表时将新表置于最外层表格之后，并保留旧表需要的单元格正文。测试对每种结果执行 `doc.check()` 并检查光标和空段落，另用 WebKit 从应用斜杠菜单转换列表。
- **AC-036-04** · Playwright WebKit 以 840 × 815 视口、2× 设备像素比加载实际 token 与编辑器样式。引导线实测宽 1 px，与列表 border box 等高，样例分别为 73 px 和 33.5 px。以下偏移量由引导线中心减去父标记墨迹包围盒中心得到，间距为线右缘至子标记左缘。普通列表每层正文差 20 px，两层差 40 px。跨待办层时正文差 46 px，其中待办复选框及间隔占 26 px。[WebKit 截图](/tmp/lyo-f036-list-guides.png)

  | 一级 → 二级 → 三级 | 二级线偏移 / 间距 | 三级线偏移 / 间距 |
  | --- | ---: | ---: |
  | 无序 → 有序 → 无序 | −0.50 / 17.25 px | −3.00 / 17.25 px |
  | 有序 → 无序 → 有序 | −4.25 / 16.75 px | −0.50 / 22.25 px |
  | 待办 → 有序 → 无序 | +0.50 / 20.25 px | −3.00 / 17.25 px |
  | 无序 → 待办 → 有序 | 待办层无线 | +0.50 / 25.25 px |
  | 有序 `12` → 有序 `ad`（起始值 30）→ 有序 `i` | +0.25 / 8.75 px | +1.25 / 22.25 px |

  原生有序标记宽度随序号、字形与字体变化。表格中的 8.75 px 是所测组合的最小值，宽序号超出固定 20 px 缩进时，间距可能进一步缩小。

- **AC-036-05** · 逐项复核 §1.4。

  1. 焦点逃逸已修复。Tab 双方向及折叠标题受控。菜单打开时由对应插件消费 Escape，空闲 Escape 保持可交给上层。普通正文保留 WebKit 的可视行方向键与 Home/End 行为，代码块消费逻辑行首尾和跨块方向键。修复了代码首行上行无法显式进入上一块的路径。
  2. 斜杠菜单结构已修复。逐项验证列表项、待办项、引用、提示框、折叠块、表头和普通单元格中的四类容器插入。事务使用 `canReplace` 检查完整片段，并以精确块边界替换。
  3. 空事务路径已核对。Tab 的捕获与派发独立。代码无缩进可删及块移动到文档边缘可消费而保持原状态。Backspace 首段及容器边界继续使用 F-024 的捕获规则。方向键和 Home/End 的编辑器路径有选区或文档修改，普通正文交给原生光标导航。
  4. 混排引导线已修复。覆盖两种普通列表混排、两种待办混排及三层嵌套。待办项的内容包装层参与深度选择，待办列表自身无线，待办下普通列表对准复选框中心。实测见上一表。

  三项门禁均以退出码 0 完成。`just check` 通过 token、架构、类型及 lint 检查。`just verify` 通过 10 项 harness 规则、300 条 Vitest（含 F-024、F-028、F-031、F-032、F-034、F-035 回归）、81 条 Rust 测试、5 条同步 Fuzz 测试，并完成 Vite 生产构建。`node scripts/harness/check-specs.mjs --verify-ac F-036` 输出 `check-specs: ok`。

  文件边界补充。依 `packages/editor/AGENTS.md` 同步更新 §3 未列出的 `tests/fixtures/editor/keymatrix.yaml`，使段落、标题及顶层列表的 Tab 行为与规格一致。旧 Backspace 回归保留原有断言，移除了断言前会提前执行同一提升的 Shift+Tab 操作。截图保存在临时目录。原生 Tauri WKWebView 尚未复测。
