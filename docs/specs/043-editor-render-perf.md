# Spec 043: 编辑器渲染与交互性能

- **Feature**: `F-043`
- **阶段**: P3（主控诊断 / GPT-6.2 Sol 实施）
- **状态**: ready
- **依赖**: F-039（输入路径性能基线）、F-032（浮层与块手柄）、F-034（块手柄）

## 1. 背景与基线（主控已实测）

F-039 之后，300 节文档（1501 块 / 58626 字符 / 8209 DOM 节点，无头 Chrome 1440×900@2x）实测：

- 输入 40 字符：ScriptDuration 0.384–0.398s（**9.6–10.0 ms/字符**），LayoutCount 81、RecalcStyleCount 56–57。
- 滚动：avg 16.6–17.3ms、p95 16.9–17.6ms、max 18.3–25.7ms。
- 启动：shell ≈87ms、FCP 112ms。

剩余的机械性浪费（代码走查 + CPU profile）：

| # | 位置 | 问题 |
|---|---|---|
| 1 | `packages/editor/src/LyoEditor.tsx:2113` | 浮层 `useLayoutEffect` **没有依赖数组**：每次渲染 5 次 `shell.querySelector` + `watchFloating()` 强制布局 + 重建 `ResizeObserver` 与 2 个 window 监听（`packages/editor/src/floating.ts:235-255`） |
| 2 | `packages/editor/src/LyoEditor.tsx:2574` | 块手柄 effect deps `[docId, initialSnapshot, readOnly, composing, trigger, menu]`：每个中文词重建 2 次，并在下次 hover 时全量 `doc.forEach`（`:2583-2584` 缓存被丢弃） |
| 3 | `packages/ui/src/index.tsx:1501` | 标题 `onChange` → `setTitle` 每键重渲整个 workspace（`saveTitle()` 只在 blur） |
| 4 | `packages/ui/src/index.tsx:1527` | `<Editor>` 无 `React.memo`：45 个 workspace state 任一变更即重渲 3212 行编辑器组件 |
| 5 | `packages/ui/src/index.tsx:598` | 标题 `IntersectionObserver` deps `[doc?.session, editorOutline]`：每键在 ~8209 节点上重跑 `querySelectorAll` |
| 6 | `packages/ui/src/index.tsx:1192` / `:992` | `visibleOutline` 每渲染重建 300 元素数组；`pinned` 未 memo |
| 7 | `packages/editor/src/floating.ts:218` | 写 `maxHeight/maxWidth` 后立刻 `getBoundingClientRect()`（强制同步布局） |
| 8 | `packages/editor/src/codeCaret.ts:100` | 每帧约 5 次布局读 |
| 9 | `packages/ui/src/index.tsx:744` | `queryMentionPages` 对 20 个命中并发 `extractOutline` |
| 10 | `packages/editor/src/LyoEditor.tsx:2913` / `:2943` | 块菜单 `items.indexOf` O(n²)；`key={JSON.stringify(...)}` |

## 2. 目标

在不改变任何可见行为的前提下，消掉上述重复渲染、重复监听重建与强制同步布局，把输入路径与 hover/滚动路径的每帧成本继续压低。

## 3. 非目标

- 不改编辑器视觉、交互语义、键位（Enter/Shift+Enter/Backspace/Tab 语义与 `tests/fixtures/editor/keymatrix.yaml` 必须保持一致）。
- 不改 Loro 单一写者、不改 IME 护栏、不改 doc-schema。
- 不做虚拟滚动 / 文档分片（另议）。
- 不新增依赖。

## 4. 文件边界

允许修改：

- `packages/editor/src/LyoEditor.tsx`、`packages/editor/src/floating.ts`、`packages/editor/src/codeCaret.ts`、`packages/editor/src/blockHandle.ts`
- `packages/ui/src/index.tsx`
- `tests/editor.test.ts`、`tests/app-shell.test.ts`、`tests/fixtures/editor/keymatrix.yaml`（仅当键位语义**确实**需要同步；默认不得改）
- `tests/perf-budget.ts`（如需调整预算，**只允许放宽到已实测值并说明**）

禁止修改：`docs/roadmap/features.json`、`docs/PROGRESS.md`、其它 spec、`packages/editor/src/editor.css`、`packages/ui/src/ui.css`、`packages/design-tokens/tokens.json`、`crates/**`。

## 5. 验收标准

- **AC-043-01**：浮层与块手柄不再随渲染/输入重建。
  - 浮层 effect 必须有正确依赖；`ResizeObserver` 与 window 监听在依赖不变时**不得**重建（新增测试断言监听注册次数）。
  - 块手柄 effect 不得因 `composing` / `trigger` / `menu` 变化而丢弃文档级缓存；hover 路径不得每次全量 `doc.forEach`。
  - 浮层定位、块手柄位置、菜单开合、hover 显隐行为与现在一致（含 F-032 / F-034 / F-037 已验收的几何）。
- **AC-043-02**：标题输入与大纲变化不再重渲整棵 workspace。
  - 标题输入期间不得触发编辑器组件重渲染（`<Editor>` 需 `React.memo` 或等效隔离），也不得触发标题 `IntersectionObserver` 重建。
  - 大纲列表与置顶列表需 memo；`editorOutline` 变化只影响大纲面板。
  - 标题保存语义不变（blur 提交、`saveTitle()` 行为一致）。
- **AC-043-03**：布局读写收敛。
  - `floating` 不得「写样式后立刻读布局」；`codeCaret` 每帧布局读次数下降到 ≤2（记录前后对比）。
  - `@` 提及查询不得对全部命中并发 `extractOutline`（改为限量或惰性）。
  - 块菜单不得使用 O(n²) 查找与 `JSON.stringify` 作为 key。
- **AC-043-04**：回归、门禁与实测。
  - 既有编辑器/外壳/键位/光标/浮层/块手柄/输入法测试全部通过。
  - `just check`、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-043` 全部通过。
  - 本 spec 第 6 节记录 perf1 复测：输入 40 字符的 ScriptDuration 与 ms/字符、LayoutCount / RecalcStyleCount、滚动 avg/p95/max、启动 shell/FCP，与本 spec §1 基线对照（要求输入 ms/字符**不高于** 9.6，理想 ≤8）。
  - 证据路径必须是仓库内或可复现的产物（不要只写 `/tmp` 一次性路径；若用 `/tmp`，需同时把关键数据写进本 spec 表格）。

## 6. 实施记录（实施者填写）

（待填）
