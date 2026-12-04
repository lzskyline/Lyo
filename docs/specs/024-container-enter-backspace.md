# Spec 024: 容器块 Enter/Backspace 行为修正（引用/高亮块/折叠块/列表/表格）（Phase E）

- **Feature**: `F-024`
- **阶段**: P3（Opus 5.5 主控设计 / GPT-6.2 Sol 实施）
- **状态**: 已完成

## 1. 背景与目标

用户反馈两点。第一，引用块无法用连续两次回车退出，只能用鼠标点到块外。第二，在引用第二行（空行）开头按 Backspace，整个引用都被拆掉了。主控用 `runKeyAction` 对 `packages/editor/src/keymap.ts` 做了探针审计（2026-12-04），确认以下问题，按严重度排序：

| # | 现象（探针实测） | 根因 | 严重度 |
|---|---|---|---|
| P1 | 顶层段落位于 `bullet_list`/`table`/`callout`/`toggle` 之后时，在空段落开头按 Backspace，抛出 `TransformError: Cannot join paragraph onto <node>`，按键失效 | `applyBackspace` 只做了 `canJoin` 判断就直接 `tr.join`，空段落能通过这项检查，但 join 本身非法 | 崩溃 |
| P2 | 在 `diagram` 下方的空段落开头按 Backspace，diagram 被删除，结果为 `doc(paragraph())` | `previous?.isAtom` 分支直接删除了前一个原子块 | 丢数据 |
| P3 | 在 toggle 任意子段落开头按 Backspace（非空首段，或任意非首段），整个 toggle 被替换成其内容，`summary` 标题丢失 | `liftCurrentBlock` 对 blockquote、callout、toggle 一律用 wrapper 的内容替换整个 wrapper | 丢数据 |
| P4 | 引用、高亮块中**任意**段落开头按 Backspace，都会解除整个容器（例如 `quote(abc, def)` 在 def 开头按 Backspace，结果为 `p(abc), p(def)`） | 同上 | 高（用户已反馈） |
| P5 | 引用、高亮块、toggle 中的空段落按 Enter 会不断新增空段落，无法退出容器（嵌在列表里的引用同样如此） | `applyEnter` 只有列表项实现了「空行退出」 | 高（用户已反馈） |
| P6 | 列表项的非首段落（`list_item(p(a), p(b))` 中 b 的开头）按 Backspace，整个列表项被提出列表 | `liftCurrentBlock` 不区分光标是否在首个子块 | 中 |
| P7 | 表格单元格中第二段开头按 Backspace，没有任何反应（返回 handled=true 但文档不变） | `applyBackspace` 的 join 只处理 depth 1 | 中 |
| P8 | 嵌套列表的空项按 Enter，变成父列表项中的一个普通段落，而不是「向外缩进一级，成为父列表的同级项」 | 空项走的是 `liftCurrentBlock`，而它把空项提成了段落 | 中 |
| P9 | 顶层非空段落位于列表、引用或任务列表之后时，开头按 Backspace 无反应 | join 被 `canJoin` 拒绝后仍返回 true | 中 |

目标：对齐 Notion、飞书、wolai 的通用心智模型。**Enter 在空行上表示退出当前容器的一层；Backspace 在行首表示与前一块合并，只有在容器首块才把当前块移出容器；任何按键都不得抛出异常，也不得删除非空内容或原子块。**

## 2. 非目标

- 不改 `packages/doc-schema/schema.json` 和 `packages/editor/src/schema.ts` 的节点定义。
- 不改 Markdown 快捷输入（`applyMarkdownBlockOnEnter`、`undoMarkdownInput`）、代码块 Enter（`applyCodeEnter`）、Tab 缩进、`Mod-Shift-↑/↓` 块移动。
- 不改块末尾的 Delete（`handled=false` 时交给 baseKeymap 处理，保持现状）。

## 3. 用户可见行为与接口契约

以下规则中，「容器」指 `blockquote`、`callout`、`toggle`；「列表项」指 `list_item`、`task_item`；「单元格」指 `table_cell`、`table_header`。规则以**最内层**祖先容器为准（例如嵌在列表项里的引用，先处理引用这一层）。

1. **Enter：容器内空段落退出容器（修 P5）**
   条件：选区为空，当前块是空 `paragraph`，且是容器的直接子块。
   - **末尾子块，且容器还有其他子块**：删除这个空段落，在容器之后插入一个空 `paragraph`，光标放在新段落中。效果是「回车两次退出」：在 `abc` 末尾按 Enter 得到空行，再按 Enter 就退出容器。
   - **唯一子块**：
     - blockquote、callout：整个容器替换为一个空 `paragraph`，光标放在其中。
     - toggle：保留 toggle 及其 `summary`，容器内保留这个空子段落以满足 `block+`，在 toggle 之后插入空 `paragraph` 并把光标放进去。
   - **中间子块**：
     - blockquote、callout：在该位置把容器拆成两段，两段属性相同（callout 的 `tone`、`icon` 等全部保留）。两段之间放一个顶层空 `paragraph`，光标放在其中。
     - toggle：不拆分（避免复制 summary），保持现有的普通分段行为。
   - 容器嵌在列表项或另一个容器里时，退出只跳出一层，新段落成为外层父节点的子块。
2. **Backspace：非首子块行首与前一块合并（修 P4、P6、P7）**
   条件：选区为空，光标在 textblock 开头，当前块是容器、列表项或单元格的**非首个**直接子块。
   - 前一个兄弟是 textblock：把当前块的内容合并到它的末尾，光标停在合并点。容器、列表项、单元格保持原状，不被解除。
   - 前一个兄弟是非 textblock 的容器或列表：光标移到它最深的最后一个 textblock 的末尾。当前块为空则直接删除；非空则把文本并入那个 textblock。
   - 前一个兄弟是原子块：见规则 4。
3. **Backspace：首子块行首（修 P3、P4）**
   - **blockquote、callout**：只把当前这一个子块移到容器之前（成为容器的前一个兄弟），其余子块仍留在容器内。只有当容器仅剩这一个子块时，容器才被它的内容替换（行为等同于「取消引用」）。
   - **toggle**：
     - 首子块为空：沿用现状，焦点回到 summary 输入框（由 `returnToToggleSummary` 处理，仅在 view 层生效）。
     - 首子块非空（以及 `runKeyAction` 纯状态路径下首子块为空）：**绝不**丢弃 `summary`。返回 handled，文档保持不变。
   - **列表项**：首段落开头沿用现有行为（`liftCurrentBlock` 把该项提出列表，变为段落）。
   - **单元格**：首段落开头为 no-op（handled=true，文档不变），绝不删除单元格、行或表格。
4. **Backspace：前一块是原子块（修 P2）**
   适用于 `diagram`、`file_attachment`、`image`、`horizontal_rule`、`math_block`，以及其他 `isAtom` 的块节点。
   - 当前段落为空：删除这个空段落，然后用 `NodeSelection` 选中前面的原子块。
   - 当前段落非空：只用 `NodeSelection` 选中前面的原子块，文档不变。
   - 再按一次 Backspace 或 Delete，才走现有的删除选中节点逻辑。**原子块绝不会被一次行首 Backspace 删除。**
5. **Backspace：顶层段落位于容器、列表或表格之后（修 P1、P9）**
   - 前一块是 `bullet_list`、`ordered_list`、`task_list`、blockquote、callout 或 toggle：
     - 当前段落为空：删除它，光标移到前一块最深的最后一个 textblock 的末尾。
     - 当前段落非空：把文本并入那个 textblock。
   - 前一块是 `table`：
     - 当前段落为空：删除它，光标移到最后一个单元格最后一个 textblock 的末尾。
     - 当前段落非空：no-op（handled，文档不变）。
   - 前一块是 code_block：维持现状（空段落被删除，光标进入代码块末尾）。非空段落：维持现状。
   - heading 行首 Backspace 仍先变为 paragraph（现有规则，优先级不变）。
6. **Enter：嵌套列表空项向外缩进（修 P8）**
   - 空列表项（或任务项）位于嵌套列表中（祖先链上还有一个列表项）时，按 Enter 将它提升为外层列表的一个兄弟项，插在父项之后，与 prosemirror-schema-list 的 `liftListItem` 语义一致。光标放在新项的段落中。任务项提升后仍为 `task_item`，`checked: false`；若外层是普通列表，类型不兼容，按 schema 允许的最近类型降级处理，不得抛异常。
   - 顶层空列表项按 Enter 退出列表、变为段落：维持现状。
7. **健壮性**
   - `runKeyAction` 对 `Enter`、`Backspace`、`Delete`、`Shift-Enter` 在任意合法文档、任意光标位置都**不得抛异常**。
   - 产出的 `tr.doc.check()` 必须通过。
   - 实现时优先使用 `canJoin`、`canSplit`、`liftTarget`、`ReplaceStep` 等前置校验，并在 `try/catch` 外不留可抛出的路径。生产代码禁用 `!` 非空断言绕过检查。
   - 每次按键只产生一个 transaction，即一个 Undo 步骤。

## 4. 文件边界

允许改动：
- `packages/editor/src/keymap.ts`（主改动）
- `packages/editor/src/toggleView.ts`（仅在需要与 toggle 规则对齐时）
- 如需复用 `prosemirror-commands` 或 `prosemirror-schema-list` 的 `joinBackward`、`liftListItem` 等，只能使用 `packages/editor` 已有的依赖；新增依赖须先说明理由
- `tests/editor.test.ts`、`tests/fixtures/editor/keymatrix.yaml`
- `docs/specs/024-container-enter-backspace.md`（仅回填实施说明）

禁止：
- 改 schema、doc-schema、UI 包、Rust。
- 修改已有 keymatrix 用例的期望值，除非该用例本身就编码了本 spec 要修的错误行为；如有此类修改，须在实施说明中逐条列出。

## 5. 失败模式与安全边界

- 零丢数：任何 Enter、Backspace 不得删除非空文本、原子块或 toggle summary。规则 2、5 中的「合并」只移动文本，不丢弃 marks。
- 不可应用的变换一律退化为 no-op（返回 true 以阻止浏览器默认行为，或返回 false 交给 baseKeymap，以现有约定为准），不得抛异常。

## 6. 性能影响

只涉及按键时的局部变换，不进入首屏启动路径。

## 7. 验收条款（Acceptance Criteria）

| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-024-01` | blockquote、callout、toggle 内末尾空段落按 Enter 退出到容器之后，`quote(p(abc))` 在末尾连按两次 Enter 得到 `quote(p(abc)), p()`；唯一空子块、中间空子块的结果符合规则 1（callout 拆分后两段属性一致，toggle summary 保留）；嵌在列表项中的引用只退出一层 | unit (Vitest) |
| `AC-024-02` | 容器、列表项、单元格内非首子块行首按 Backspace，与前一兄弟合并，容器结构保留：`quote(p(abc), p())` 得 `quote(p(abc))`，`quote(p(abc), p(def))` 得 `quote(p(abcdef))`，`list_item(p(a), p(b))` 得 `list_item(p(ab))`，单元格中的 `p(c), p(d)` 得 `p(cd)` | unit (Vitest) |
| `AC-024-03` | 首子块行首按 Backspace：`quote(p(a), p(b))` 得 `p(a), quote(p(b))`；`quote(p(a))` 得 `p(a)`；toggle 的 summary 在任何情况下都不丢失；单元格首段落 no-op | unit (Vitest) |
| `AC-024-04` | 原子块（diagram、file_attachment、image、horizontal_rule）之后的段落行首按 Backspace 不删除原子块：空段落被删除，并以 NodeSelection 选中原子块；非空段落文档不变，原子块被选中 | unit (Vitest) |
| `AC-024-05` | 顶层段落位于 bullet_list、task_list、blockquote、callout、toggle、table 之后时，行首按 Backspace 不抛异常，结果符合规则 5（空段落删除且光标进入前块末尾；非空段落并入，或在 table 后 no-op） | unit (Vitest) |
| `AC-024-06` | 嵌套列表的空项按 Enter，成为外层列表中位于父项之后的兄弟项；顶层空项仍退出列表 | unit (Vitest) |
| `AC-024-07` | 健壮性：构造一份覆盖全部容器、列表、表格、原子块、代码块、heading 的样例文档，在每个 textblock 的开头、中间、末尾分别执行 Enter、Backspace、Delete、Shift-Enter，全部不抛异常且 `doc.check()` 通过；上述每类变更都是单次 Undo 可完整还原；keymatrix.yaml 新增 blockquote、callout 退出与合并用例 | unit (Vitest) |

## 8. 实施说明

- `packages/editor/src/keymap.ts` 按光标的直接父容器处理 Enter 和 Backspace。空段落退出一层，引用和高亮块拆分时保留属性。首个空段落后仍有子块时，引用和高亮块把空段落移到容器前，折叠块沿用普通分段。嵌套空列表项提升到最近的外层列表，按外层列表类型创建对应的项，保留其余列表内容及编号。
- 行首 Backspace 使用通过 schema 校验的 `ReplaceStep` 移动内容，保留原有 marks。合并目标不支持现有内容时保留文档。前方为原子块时先选择，第二次 Backspace 或 Delete 才删除该块。删除后如果父节点需要一个子块，在原位置补空段落。折叠块空首段的焦点回退仍经 `returnToToggleSummary`。
- `tests/editor.test.ts` 覆盖 AC-024-01 至 AC-024-07。健壮性测试逐个检查 textblock 的开头、中间、末尾及四种按键，验证 `doc.check()`、事务数量及逆向还原，并通过挂载编辑器实测 Loro 单步撤销。
- `tests/fixtures/editor/keymatrix.yaml` 新增引用和高亮块各两条用例，覆盖尾部空段按 Enter 退出和第二段行首按 Backspace 合并。原有 keymatrix 期望全部保留。现有 F-007 原子块回归用例原先预期一次 Backspace 删除分隔线，现预期第一次选择分隔线、再按 Delete 删除。
