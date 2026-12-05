# Spec 045: KaTeX 公式渲染（行内与块级，离线）

- **Feature**: `F-045`
- **阶段**: P3（主控诊断 / GPT-6.2 Sol 实施）
- **状态**: ready
- **依赖**: F-005（Markdown 与输入规则）、F-022（图表离线沙箱与缓存）、F-019（首屏启动路径约束）

## 1. 背景与根因（主控已实测）

PRD 要求「KaTeX 本地离线公式」，但**渲染从未实现**：

- `packages/editor/src/schema.ts:376-380`：`math_block` 的 `toDOM` 只输出 `["div", { "data-type": "math-block" }, node.attrs.source]`。
- `packages/editor/src/schema.ts:491`：`math_inline` 同理只存 source。
- `packages/editor/src/inputRules.ts:27,106,118`：已有 `$…$` / `$$…$$` 输入规则，能建节点但不渲染。
- 全仓 `rg -i katex` 只命中守卫与文档（`apps/lyo-app/vite.config.ts:48`、`scripts/harness/check-startup-imports.mjs:9`、PRD、AGENTS.md、specs 001/005/007/008），**package.json 无 katex 依赖**（dist 里的 `katex-*.js` 来自 mermaid 的传递依赖）。
- 运行时表现：块公式显示为灰色代码框里的字面 `\int_0^1 x^2 dx = \frac{1}{3}`，行内 `$E = mc^2$` 渲染成纯文本。

## 2. 目标

1. 行内与块级公式**本地离线**渲染为 KaTeX HTML/CSS，不发任何网络请求。
2. 编辑体验：源码可编辑、语法错误不崩、渲染有缓存（大文档不重复渲染）。
3. 序列化与导出保持单一来源：doc-schema 只做加法，Markdown / 纯文本 / 分块导出仍只在 Rust 实现，未知节点仍原样保留。

## 3. 非目标

- 不做 Typst / Mermaid / PlantUML 的改动。
- 不做公式编辑器（可视化编辑）、不做 LaTeX 宏管理、不做 MathML 导出。
- 不改离线不变量（**KaTeX 不得进入首屏启动路径**，必须懒加载）。

## 4. 硬约束

- **必须写 ADR**：新增核心依赖（katex）按 `docs/adr/` 规范新增一条 ADR，说明选型、版本、离线与打包策略、替代方案与后果。
- `loro` crate 与 `loro-crdt` npm 版本锁定关系不受影响。
- 样式只能用 `var(--lyo-*)`；KaTeX 自带 CSS 需以不破坏 token 门禁的方式引入（`check-tokens` 必须通过），并覆盖暗色主题可读性。
- 渲染必须经过与图表一致的安全边界（不得执行任意脚本；KaTeX 需关闭 `trust` / 危险宏）。

## 5. 文件边界

允许修改：

- `packages/editor/src/schema.ts`、`packages/editor/src/mathView.ts`（新增）、`packages/editor/src/inputRules.ts`（仅在需要时）、`packages/editor/src/editor.css`（仅新增公式相关规则）
- `packages/doc-schema/schema.json`（**只做加法**，并按 `docs/playbooks/change-doc-schema.md` 走流程）
- `package.json` / `pnpm-lock.yaml`（新增 katex 依赖）
- `apps/lyo-app/vite.config.ts`（懒加载分包与首屏守卫）
- `crates/lyo-core/src/**`（仅当导出/序列化需要，且必须保持「序列化只在 Rust 实现」）
- `docs/adr/**`（新增 ADR）
- `tests/editor.test.ts`、`crates/lyo-core/tests/*.rs`（**只增不删**）

禁止修改：`docs/roadmap/features.json`、`docs/PROGRESS.md`、其它 spec、`packages/ui/src/ui.css`、同步协议与存储格式。

## 6. 验收标准

- **AC-045-01**：离线渲染。
  - 行内 `$…$` 与块级 `$$…$$` 渲染为 KaTeX 输出；粘贴与输入规则都能得到渲染结果。
  - 渲染全程无网络请求（离线不变量成立）；KaTeX 及其 CSS 不进入首屏启动图（`check-startup-imports` 通过）。
  - 暗色与浅色主题下公式可读（记录对比截图）。
- **AC-045-02**：编辑体验与健壮性。
  - 源码可编辑（进入编辑态显示源码、退出后渲染），不得破坏既有输入法护栏。
  - 语法错误时显示可读错误提示，**不得抛异常、不得让编辑器崩溃、不得丢失源码**。
  - 渲染结果有缓存（同一 source 不重复渲染；大文档连续输入不卡顿）。
  - 不得执行不可信宏（`trust` 关闭或等效），不得注入 HTML/脚本。
- **AC-045-03**：schema、序列化与导出。
  - doc-schema 变更只做加法，既有文档与未知节点原样保留；`check-doc-schema` 通过。
  - Markdown 导出保留可逆的公式源码（`$…$` / `$$…$$`），纯文本与分块导出不得丢失公式语义。
  - 撤销/重做、Loro 单一写者、远端同步后的公式渲染一致。
- **AC-045-04**：回归、门禁与 ADR。
  - 新增 ADR 落地（选型、版本、离线与打包策略、后果）。
  - `just check`、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-045` 全部通过。
  - 本 spec 第 7 节记录：渲染前后截图、错误公式表现、缓存命中数据、dist 体积变化、证据路径。

## 7. 实施记录（实施者填写）

- 实现文件为 `packages/editor/src/mathView.ts`、`packages/editor/src/LyoEditor.tsx`、`packages/editor/src/schema.ts` 与 `packages/editor/src/editor.css`，依赖锁定为 `katex@0.19.1`，并新增 `docs/adr/0015-katex-offline-math.md`。
- 渲染前后对比由主控在 macOS 浅色与深色主题样板页复核。错误公式显示“公式语法错误”文本，源码仍保留在 textarea 或行内源码节点。
- 缓存证据由 `tests/editor.test.ts` 的 `AC-045-01` 用例读取 `mathRenderStats()`，两个相同块公式只产生一次 KaTeX 渲染调用并命中一次缓存。
- 启动图证据为 `node scripts/harness/check-startup-imports.mjs` 与 `node scripts/harness/check-tokens.mjs`。Vite 构建后的字体资产、总 dist 体积和截图路径由主控验收时补录。

### 修补轮实施记录

- 行内公式装饰迁移至插件状态，事务优先复用映射后的 `DecorationSet`，widget 使用包含 source occurrence 的稳定 key。无关编辑不会重建未变化公式 DOM，也不会重复调用 KaTeX。
- 块公式 NodeView 对齐 schema 使用 `div`，预览区支持 Tab 聚焦与 Enter、F2、空格进入源码，Escape 返回预览。源码输入在 IME composition 期间暂缓 dispatch，并在 `compositionend` 同步。
- 渲染缓存上限为 256 条，失败结果不缓存，KaTeX 与样式加载失败会重置 promise 以支持后续重试。预览最小高度改为 `--lyo-space-10`，源码 textarea 保留 `--lyo-size-diagram-source-min`。
- 新增测试覆盖 AC-045-01 稳定 widget 与缓存边界、AC-045-02 光标切换、键盘编辑和 IME 护栏。`pnpm exec vitest run tests/editor.test.ts` 通过 220 项，`just check`、TypeScript 检查与 F-045 spec 校验通过。浏览器 perf5 指标由主控复测补录。

### 第三轮：行内源码权威来源

- 行内公式的文本节点作为唯一权威源码。`attrs.source` 仅作为创建时的遗留副本与空文本回退，不再优先参与渲染、粘贴解析或 Markdown/Typst 导出。
- 新增 AC-045-02 行内公式编辑后离开光标仍渲染新文本，以及 AC-045-03 旧 `source` 属性与文本不一致时渲染、剪贴板解析和导出取文本的回归测试。

### 主控审查与验收（2026-12-05）

- 三轮结构：第一轮实现渲染；主控实测发现行内插件每键重建全部 widget（`prosemirror-view@1.44.0` 的 `WidgetType.eq` 在没有稳定 `spec.key` 时判定不等）造成性能回退，另发现 `--lyo-surface-secondary` 不存在、块公式键盘不可达、渲染缓存无上限等 6 处问题，委派第二轮修补；第二轮主控实测又发现行内源码被重复存储（文本 + `attrs.source`）导致编辑后渲染与导出仍用旧源码，委派第三轮改为 text-as-truth。
- 第三轮方案取舍：明确禁止用 `appendTransaction` 把 `attrs.source` 同步为文本——会多产生一个事务，而 `packages/editor/src/index.ts` 的 `UndoManager` 是 `mergeInterval: 0`，一次编辑会变成两次撤销；同时禁止用 `filterTransaction` 拦截公式内编辑或把 mark 改成不可编辑。`attrs.source` 保留为创建时的遗留副本与空文本回退，schema 未变。
- 判别性测试（均已验证：把读取改回 attrs 优先即失败）：`tests/editor.test.ts` 的 `AC-045-02 renders the edited inline source after the caret leaves the formula`、`AC-045-03 prefers the inline text over a stale source attribute`；`crates/lyo-core/tests/f009_ac.rs` 的 `ac_045_03_math_inline_exports_prefer_text_for_markdown_and_typst`（Markdown 含 `$E = mc^3$`，且与旧 attrs 变体的 PDF 字节不同）。
- 门禁（主控复跑，全量）：`just check` 退出码 0；`just verify` 退出码 0（**357 Vitest / 87 Rust nextest / 5 fuzz / 10 harness / check-tokens / check-specs / Vite build**）；`node scripts/harness/check-specs.mjs --verify-ac F-045` 输出 `check-specs: ok`。
- 门禁偶发失败记录：首跑全量 `just verify` 时 `tests/tables-clipboard.test.ts` 的「100 行 Excel 粘贴在性能预算内」用例失败（`expected 51.84050000000002 to be less than 50`）。该用例是单次墙钟采样（`perfBudget(50)`），在全量并行（9 个 vitest 文件 + Rust nextest + fuzz）下偶发超时；单独重跑该文件 3 次均 13 passed，重跑全量 `just verify` 通过。与本 feature 无关，未放宽预算，已记入 backlog `B-21`。
- 浏览器实测（无头 Chrome 1440×900@2x + CDP，preview 构建；`perf5` = 300 节文档 + 300 行内公式 + 30 块公式，1,531 块 / 72,334 字符 / 26,720 DOM 节点）：

| 指标 | 第一轮 | 第二轮 | 第三轮（两次） | 无公式对照 |
| --- | --- | --- | --- | --- |
| script（ms/字符） | 17.32 | 9.75 | 10.05 / 9.90 | 8.00 |
| layout（ms/字符） | 18.48 | 1.60 | 1.57 / 1.60 | 1.35 |
| style（ms/字符） | 44.77 | 0.80 | 0.82 / 0.82 | 0.78 |
| LayoutCount / RecalcStyleCount | 160 / 129 | 80 / 55 | 80 / 55 | 81 / 57 |
| 输入 40 字符 wall | 3,897 ms | 792 ms | 778 / 804 ms | 502 ms |
| 滚动 avg / p95 / max（ms） | 16.71 / 18.2 / 27 | 16.56 / 18.1 / 19.3 | 16.67 / 18.3 / 18.7、16.66 / 18.2 / 18.7 | 16.57 / 18.3 / 18.7 |

  三轮中 300 个行内公式与 30 个块公式全部渲染（`mathInlineRendered 300` / `mathBlockRendered 30`）；粘贴同步 269–275 ms。
- 功能实测（`scene31`）：块公式键盘路径可用——预览可 Tab 聚焦（`tabIndex=0` / `role="button"` / `aria-label="公式预览"`），`Enter` 进入源码并聚焦 textarea，输入更新 `data-source` 并重渲染，`Escape` 回到预览且焦点归还；预览最小高度 160px → 40px（`--lyo-space-10`），块高 109 / 85 px；背景浅色 `rgb(245,246,247)`、深色 `rgb(33,34,38)`；非法公式显示「公式语法错误：KaTeX parse error: …」且源码保留；外部资源请求 0（离线成立）；`KaTeX_Main` / `KaTeX_Math` / `KaTeX_Size1` / `KaTeX_Size2` 字体本地加载。
- 缺陷修复实测（`scene34`）：点 widget → 源码显示 → 光标放进源码中间输入 ` + 1` → 离开公式后 widget 的 `data-source` 由 `E = mc^2` 变为 `E =  + 1^2`（修复前仍是旧值，编辑在视觉上丢失）。`attrs.source` 仍为旧值属预期（遗留副本，不再被任何读取路径优先使用）。
- dist 体积：总 `dist` 28,344 KB；KaTeX 字体 59 个文件共 1,072,948 字节；`katex-*.js` 两个 chunk（261,902 与 262,110 字节，其中一个来自 mermaid 的传递依赖、本 feature 之前已存在）；`katex-*.css` 30,254 字节。全部懒加载，未进入首屏启动图（`check-startup-imports` 与 `apps/lyo-app/vite.config.ts` 的 `generateBundle` 守卫均通过）。
- 未做项与已知限制：行内插件每事务仍会全量 `state.doc.descendants` 收集公式（不再重建 DOM），因此 script 比无公式对照高约 1.9–2.0 ms/字符，可作为后续优化；点 widget 后光标落在公式起点，要编辑源码需再点一次源码文本或用方向键；`attrs.source` 作为遗留副本保留在 schema 中（未清理）；证据截图（`/tmp/lyo-*.png`）为临时产物，未入库。
