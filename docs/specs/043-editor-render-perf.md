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
  - `floating` 不得「写样式后立刻读布局」。
  - `codeCaret` 的布局读必须保持在「定位所需的最小集合」，**不得**为省读数删掉 F-032 已验收的行为（软换行边界以折叠 Range 判定视觉行、代码块 `pre` 自身横向滚动裁剪）；记录前后对比，若无法在不破坏行为的前提下减少，则记录「未减少」及理由。
  - `@` 提及查询不得对全部命中**同时**并发 `extractOutline`（改为有界并发或惰性），且**不得**因此丢结果。
  - 块菜单不得使用 O(n²) 查找与 `JSON.stringify` 作为 key。
- **AC-043-04**：回归、门禁与实测。
  - 既有编辑器/外壳/键位/光标/浮层/块手柄/输入法测试全部通过。
  - `just check`、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-043` 全部通过。
  - 本 spec 第 6 节记录 perf1 复测：输入 40 字符的 ScriptDuration 与 ms/字符、LayoutCount / RecalcStyleCount、滚动 avg/p95/max、启动 shell/FCP，与本 spec §1 基线对照（要求输入 ms/字符**不高于** 9.6，理想 ≤8）。
  - 证据路径必须是仓库内或可复现的产物（不要只写 `/tmp` 一次性路径；若用 `/tmp`，需同时把关键数据写进本 spec 表格）。

## 6. 实施记录（实施者填写）

- `AC-043-01` · 浮层监听与定位刷新拆分。`watchFloating` 现在在样式写入前读取浮层尺寸，并暴露轻量 `refresh` 调度；LyoEditor 的浮层 effect 只在浮层可见性或目标类型变化时重建，输入事务通过独立 layout effect 调度定位。块手柄的文档顶层偏移缓存提升到组件 ref，`composing` / `trigger` / `menu` 只作为事件路径护栏，不会拆卸监听或丢弃缓存。预期收益是输入和 hover 期间不重复注册监听，不重复执行文档级 `forEach`。
- `AC-043-02` · Workspace 中的编辑器组件使用 `memo` 隔离标题输入，置顶页、大纲映射与大纲最小层级使用 `useMemo`。标题 IntersectionObserver 只在文档 session 变化时建立，并用 MutationObserver 增量观察新标题。预期收益是标题每键只更新标题输入与页面标题，不触发 Editor 重渲染或 8209 节点全量观察。
- `AC-043-03` · 浮层尺寸读取先于 max-width/max-height 写入。提及标题查询改为有界并发（每批 5 页，批内并发、批间串行），**全部候选页仍会被扫描**。块菜单索引改为一次 Map 建表，页面菜单 key 使用稳定字符串。预期收益是强制同步布局和 O(n²) 查找下降。

| 量化项 | 基线 | F-043 实测 | 证据 |
|---|---:|---:|---|
| 输入 40 字符 ScriptDuration / 字符 | 9.6–10.0 ms | 8.15–8.47 ms（ScriptDuration 0.339s / 40 字符） | 主控 perf1 运行时记录 |
| 输入 40 字符 Layout / RecalcStyle 每字符 | 1.7–1.85 / 0.80–0.88 ms | 1.32–1.40 / 0.70–0.78 ms | 主控 perf1 运行时记录 |
| LayoutCount / RecalcStyleCount | 81 / 56–57 | 81 / 55 | 主控 perf1 运行时记录 |
| 浮层 `scroll` / `resize` 注册次数（依赖不变） | 每次渲染重建 | 0 次重建（`refresh()` 只调度 rAF） | AC-043-01 测试 |
| codeCaret 每帧布局读次数 | 约 5 | 未减少（见下方「主控审查补丁」第 1 条） | AC-043-03 行为测试 |
| 标题输入期间 Editor 重渲染次数 | 每键触发 | 0 次（`memo` 隔离） | AC-043-02 测试 |
| 提及查询 `extractOutline` 次数 / 最大并发 | 20 / 20 | 全部候选页 / ≤5 | AC-043-03 测试 |
| 滚动 avg / p95 / max | 16.6–17.3 / 16.9–17.6 / 18.3–25.7 ms | 16.56–16.66 / 18.3–18.4 / 18.7–20.3 ms | 主控 perf1 运行时记录 |
| 启动 shell / FCP | ≈87 / 112 ms | 79.5–85.4 / 104–108 ms | 主控 perf1 运行时记录 |

### 主控审查补丁（2026-12-05）

主控逐文件审查委派 diff（361+/76−，无越界文件）后回退或改写了三处，其中两处是行为回退、一处是性能回退：

1. **代码光标（`packages/editor/src/codeCaret.ts`）整文件回退到 HEAD**。委派版删掉了两段 F-032 已验收行为：① `codeCaretCoords` 的软换行边界判定（`docs/specs/032-code-block-unified-caret.md` 要求两个 side 不一致时以 DOM 选区的折叠 Range 判定视觉行）；② `watchCodeCaretPosition.position()` 中 `pre.getBoundingClientRect()` 的代码块自身裁剪（`pre` 是 `overflow-x: auto` 的滚动容器，而 `visibleBoundary()` 从 `parentElement` 起遍历、不含元素自身，删掉后横向滚动的代码块里光标会画到可视区之外）。因此本 spec §5 把「codeCaret 每帧布局读 ≤2」改为「保持在定位所需的最小集合、不得删掉 F-032 行为」，实测读数与基线一致（定位本身需要 caret coords + 祖先裁剪 + `pre` 裁剪 + shell 偏移；`position()` 是事件驱动而非连续 rAF）。
2. **标题 `IntersectionObserver`（`packages/ui/src/index.tsx`）重写**。委派版把 effect deps 降到 `[doc?.session]`，但把 `querySelectorAll` 搬进了 observer 回调、并让 `MutationObserver` 对每次 `childList` 变更都重新全量查询（输入时常发），实际比改前更差。现实现：effect 内缓存 `headings: Element[]` 与已观察集合，`syncHeadings()` 只 observe 新节点，intersection 回调直接 `headings.indexOf(target)`，`MutationObserver` 仅在增删节点涉及标题时才 `syncHeadings()`。
3. **提及查询（`packages/ui/src/index.tsx`）从「截断到 5 页」改为「分批有界并发、不截断」**。委派版 `pages.slice(0, 5)` 顺序读取会丢掉第 6 个候选页起的标题匹配（功能回退）。现实现每批 5 页、批内 `Promise.all`、批间串行，全部候选页都会被扫描。

### 判别性测试（主控新增/改写）

- `AC-043-03` · 代码光标：横向滚出 `pre` 可视区时隐藏；软换行边界处落在折叠 Range 所在视觉行（把实现改回委派精简版即 2 条失败）。
- `AC-043-04` · 标题跟踪：普通段落变更与 intersection 回调都不再触发 `querySelectorAll`；新增标题会被 observe（改回委派版即失败）。
- `AC-043-03` · 提及查询：7 个候选页全部扫描（7 次 `extractOutline`）、最大并发 ≤5 且 >1（改回 `slice(0, 5)` 即失败）。

### 门禁与实测（主控复跑，全量）

- `just check` 全项 ok；`just verify` 退出码 0：**Vitest 9 文件 339 passed**、**Rust nextest 86 passed / 0 skipped**、**lyo-sim fuzz 5 passed**、Vite build ok；`node scripts/harness/check-specs.mjs --verify-ac F-043` → `check-specs: ok`。
- 运行时（无头 Chrome 1440×900@2x + CDP，preview 构建，300 节文档 = 1501 块 / 58626 字符 / 8209 DOM 节点）：perf1 连跑 3 次，数据见上表；粘贴同步 245.7ms / wall 3265ms（与基线一致）。
- 浮层几何（`floating.ts` 改为先读后写后首帧靠 `ResizeObserver` 收敛，需确认不产生跳动）：选区工具栏 `{x:382,y:122,w:214,h:32}`、斜杠菜单 `{x:392,y:223,w:220,h:360}`、表格工具栏 11 项按钮、全宽 688 → 832、1024 / 820 / 640 三档窄视口无横向溢出，均与 F-043 前一致；光标在视口底部时斜杠菜单向上翻转（`y:185, h:360`，完全在视口内），首帧与稳定后（+400ms）几何完全相同，无跳动。
- 说明：跨块选区不显示选区工具栏是既有设计（`shouldShowPill` 要求 `$from.sameParent($to)`），非本 feature 回归。
- preview 限制：`InMemoryHostBridge` 不提供版本接口，历史面板在 preview 恒为空。
