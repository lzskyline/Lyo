# Spec 039: 编辑器视觉打磨与输入路径性能（巡检批次）

- **Feature**: `F-039`
- **阶段**: P3（主控诊断与实测 / 主控直接实施，用户本轮显式授权）
- **状态**: done
- **依赖**: F-038（列表间距）、F-019（外壳导航）、F-007（挂载编辑器与保存链路）

## 1. 背景与根因（主控已实测）

用户 2026-12-04 要求：「再检查一下，重点看不美观不高级和能优化性能的地方，这次你直接修改」。

主控用无头 Chrome（1440×900@2x，CDP 驱动）对 preview 构建做视觉巡检与性能实测，文档规模为 300 节 / 1501 块 / 58626 字符 / 8209 DOM 元素。

### 1.1 视觉问题

| 现象 | 根因 |
|---|---|
| Markdown 粘贴的缩进子项变成字面段落，且父列表被切成两个 `<ul>` | `packages/editor/src/inputRules.ts` 的 `parseMarkdown` 只有 task / bullet / ordered 三段扁平分支，遇到更深缩进直接落回段落 |
| 表格单元格 14px/22px 与正文 15px/25.5px 不一致 | `packages/editor/src/editor.css` 的 `:is(td, th)` 覆盖了 `font-size: var(--lyo-type-14)` 与 `line-height: var(--lyo-leading-14)` |
| Tab 选中态整行横向抖动 | `packages/ui/src/ui.css` 的 `[role="tab"][aria-selected="true"]` 加了 `font-weight: var(--lyo-weight-medium)`，字重变化改变行宽 |

### 1.2 性能根因（CPU profile，40 次 `Input.insertText`）

| 热点 | 改前 inclusive | 说明 |
|---|---|---|
| `dispatchTransaction` | 354ms（8.85ms/字符） | 每次事务的总成本 |
| 其中 `export @ LyoEditor` | **189ms（4.7ms/字符）** | `session.doc.export({ mode: "update" })` 每次按键都导出累积的因果历史 |
| `applyTransaction` | 165ms | PM apply + loro sync plugin |
| `stripCodeBlockMarks` | 全量 `tr.doc.descendants` | 每次 doc 变更都遍历整篇文档 |
| `outlineOf(doc)` | 全量 `descendants` + `textContent` | 每次 doc 变更重算大纲并通知 UI |

`import @ LyoEditor` 的 151ms **不在输入路径**：来自 preview 的 `InMemoryHostBridge`（`applyDocumentUpdateBytes` / `getDocumentMeta` / `extractOutline` / `listBacklinks` 各一次全量 import），真实 Tauri 应用为 IPC。

## 2. 目标

1. Markdown 粘贴保留列表层级。
2. 表格与正文排版统一，Tab 选中态不抖动。
3. 把每次事务的工作量限制在与变更相关的范围内：本地更新导出移出输入路径，大纲与代码块 mark 清洗不再全量扫描。

## 3. 非目标

- 不改同步协议、存储格式与 `doc-schema` 语义。
- 不改 Loro 唯一写者与 UndoManager 契约。
- 不动已被 spec 与测试固化的设计元素（侧栏叶子页 4px 对齐圆点）。

## 4. 用户可见行为与接口契约

- 粘贴 `- 一级\n  - 二级\n    - 三级`、嵌套有序、嵌套待办、续行段落：缩进子项成为父项内的嵌套列表，同级异类列表保持为独立块。
- 表格单元格继承正文 15px/25.5px。
- Tab 选中态只有颜色与底部 2px 指示线变化，字重不变。
- `LyoEditorProps.onLocalUpdate?: (readUpdate: () => Uint8Array) => void`：调用方拿到的是 reader，真正写入时才导出最新 update。`DocumentSave` 的队列元素类型为 `{ bytes: Uint8Array | (() => Uint8Array); batch: string }`，`drain()` 在写入前调用 reader，重试会重新读取最新状态。
- 大纲通知只在标题集合（level + text 序列）变化时发出，position 变化不触发。

## 5. 失败模式与安全边界

- 零丢数：reader 在 `drain()` 内同步读取后立即 `persist`，重试读取的是最新状态而非入队时的快照。
- 快照加载路径（`new Transform(parseDocumentJson(...))`，无 step）仍走全量 mark 清洗，保证外部导入的带 mark 代码块被清理。
- 大纲去重以 `outlined.current` 为准，初值 `null` 保证首帧必发一次。

## 6. 性能影响（主控复测）

| 指标 | 改前 | 改后 |
|---|---|---|
| 输入 40 字符 ScriptDuration | 0.562s（14.05ms/字符） | 0.384–0.398s（9.60–9.95ms/字符，≈ −32%） |
| 输入 wall | 800–830ms | 597–631ms |
| `dispatchTransaction` inclusive | 354ms | 187ms（4.7ms/字符） |
| 滚动 avg / p95 / max | 17.29 / 17.6 / **114.8** ms | 16.6–17.3 / 16.9–17.6 / 18.3–25.7 ms |
| 启动 shell / FCP | 99.7ms / 124ms | ≈87ms / 112ms |

LayoutCount 81、RecalcStyleCount 56–57 不变（窗口可比）。

## 7. 验收条款（Acceptance Criteria）

| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-039-01` | Markdown 粘贴把缩进子项解析为父项内的嵌套列表（无序 / 有序 / 待办），续行段落留在父项内，同级异类列表保持独立 | unit (JSDOM) |
| `AC-039-02` | 表格单元格的 CSS 规则不覆盖 `font-size` / `line-height`，继承正文排版 | unit (CSS 断言) |
| `AC-039-03` | 本地更新以惰性 reader 入队：入队时不导出，写入时导出最新 bytes | unit (JSDOM) |
| `AC-039-04` | 每次事务只做与变更相关的工作：正文输入不重复通知大纲；代码块 mark 清洗只清理该事务触及的范围 | unit (JSDOM) |

## 8. 实施记录

- **AC-039-01** · `parseMarkdown` 统一为 `parseList(lines, index, schema)`：`readListLine` 识别裸 `[ ] x`、bullet 后接 task、`- `/`* ` bullet、`\d+\.` ordered（不引入 `+`，与 InputRules 一致），`indentWidth` 把 tab 按 4 空格计；同级同 kind 才成组，更深缩进递归成嵌套列表或续行段落，空行终止，ordered 取首项 order。新增两条 Vitest 覆盖三级 bullet、嵌套有序、嵌套待办、续行段落与三类同级异类列表。
- **AC-039-02** · 删除 `:is(td, th)` 的 `font-size` / `line-height` 覆盖；scene7 复测 `td/th fontSize 15px lineHeight 25.5px`。
- **AC-039-03** · `onLocalUpdate` 改为 reader 形参（`runHistory` 与 `dispatchTransaction` 两处调用点）；`document-save.ts` 的 `Update.bytes` 接受函数并在 `drain()` 内读取；`index.tsx` 的 `saveBody` 直接入队 reader。新增 app-shell 用例断言 reader 在 enqueue 时不调用、flush 时调用一次且写入最新 bytes。输入路径的 `export` 从 CPU profile 消失。
- **AC-039-04** · `outlineOf` 用 `headingContainers`（`WeakMap<Schema, Set<string>>` + 传递闭包）跳过不可能含标题的子树，heading 命中后停止下钻；新增 `sameOutline`（只比 length + level + text）与 `outlined` ref，`dispatchTransaction` 仅在变化时通知。`stripCodeBlockMarks` 新增 `touchedRanges`（`tr.changedRange()` + 单独处理 `AddMarkStep`，用 `tr.mapping.slice(index + 1)` 映射到最终坐标），有 step 时只对触及范围做 `nodesBetween`，无 step 时保留全量清洗。新增两条 Vitest：正文输入不重复通知大纲；未触及的代码块 mark 保留、触及的代码块 mark 被清理。
- **门禁** · `just check` 退出码 0；`just verify` 退出码 0（318+ Vitest / 81 Rust nextest / 5 同步 Fuzz / Vite 生产构建）。
- **回退记录** · 侧栏叶子页 4px 对齐圆点曾被本批次删除，`just verify` 失败后恢复：spec 019 明确要求该圆点，`tests/ui-foundation.test.ts` 亦断言其 CSS。
