# Spec 046: 块级排版能力（图片宽度/对齐/图注、表格列宽拖拽、图表缩放）

- **Feature**: `F-046`
- **阶段**: P3（主控诊断 / GPT-6.2 Sol 实施）
- **状态**: ready
- **依赖**: F-035（视觉批次）、F-023（表格）、F-022（图表沙箱）、F-005（doc-schema 与导出）

## 1. 背景与根因（主控已核实）

| 能力 | 现状 |
|---|---|
| 图片宽度 / 对齐 | `packages/editor/src/imageView.ts:118-125,205-209` 只写 `src` / `alt`；`packages/editor/src/schema.ts:291-298` 无相关 attr；`packages/editor/src/slashMenu.ts:296-303` 插入后无排版入口；`packages/doc-schema/schema.json:52-58` 缺 `align` / `caption` |
| 图片图注 | 无 attr、无 UI、无导出 |
| 表格列宽 | `packages/editor/src/schema.ts:229,262` 的 `colwidth` 恒为 null；未启用 `columnResizing`；列宽无法拖拽、无法持久化 |
| 图表缩放 | `packages/editor/src/LyoEditor.tsx:525-652` 只有 source / split / preview 三态，无缩放与平移 |

## 2. 目标

1. 图片可选宽度（预设档位）与对齐（左/中/右），并可加图注。
2. 表格列宽可拖拽调整并持久化到文档（进入 Loro / doc-schema，可同步、可导出）。
3. 图表预览可缩放与平移查看（不破坏既有三态与离线沙箱）。

## 3. 非目标

- 不做图片裁剪、滤镜、在线图床。
- 不做表格行列拖拽排序、不做表格内嵌图片排版。
- 不改 Mermaid / PlantUML 渲染后端、不改沙箱与 SVG 缓存策略。
- 不改同步协议与存储格式语义；doc-schema **只做加法**。

## 4. 文件边界

允许修改：

- `packages/editor/src/schema.ts`、`packages/editor/src/imageView.ts`、`packages/editor/src/tables.ts`、`packages/editor/src/LyoEditor.tsx`（图片/表格/图表的排版控制）、`packages/editor/src/slashMenu.ts`（如需入口）、`packages/editor/src/editor.css`（仅新增排版相关规则，样式只能用 `var(--lyo-*)`）
- `packages/doc-schema/schema.json`（**只做加法**，按 `docs/playbooks/change-doc-schema.md` 流程）
- `crates/lyo-core/src/**`（仅当导出/序列化需要；序列化只在 Rust 实现）
- `packages/design-tokens/tokens.json`（如需新 token，**只做加法**）+ `just gen-tokens`
- `tests/editor.test.ts`、`crates/lyo-core/tests/*.rs`（**只增不删**）

禁止修改：`docs/roadmap/features.json`、`docs/PROGRESS.md`、其它 spec、`packages/ui/src/ui.css`、同步协议、`loro` / `loro-crdt` 版本。

## 5. 验收标准

- **AC-046-01**：图片宽度与对齐。
  - 选中图片后出现排版入口（宽度档位与左/中/右对齐），设置立即生效并写入文档 attr。
  - 宽度用预设档位（如 25/50/75/100%），不得引入自由像素拖拽导致的布局破坏；图片在窄视口下不得造成横向溢出。
  - 对齐与宽度在撤销/重做、远端同步、重新打开后保持一致。
- **AC-046-02**：图片图注。
  - 可添加/编辑/删除图注，图注为文档内容（可导出、可搜索），不得是纯 CSS 伪元素。
  - 图注为空时不占位；图注样式使用 token，暗色可读。
- **AC-046-03**：表格列宽拖拽。
  - 启用列宽拖拽（`columnResizing` 或等效），拖拽手柄命中区域不小于 8px，拖拽时有可见反馈。
  - 列宽写入 `colwidth` 并持久化到文档（进入 Loro / doc-schema），撤销/重做、同步、重新打开后保持。
  - 未设置列宽的表格保持现有自适应行为；不得回退 F-023 已验收的表格功能（合并/拆分、标题行/列、单元格背景、表格工具栏）。
  - 固定布局下长内容不得撑破表格（不得出现横向溢出）。
- **AC-046-04**：图表缩放与平移。
  - 预览态支持缩放（按钮 + 快捷键）与拖拽平移，双击或按钮复位。
  - 不破坏 source / split / preview 三态与既有控件；缩放不触发重新渲染后端（复用 SVG 缓存）。
  - 缩放/平移是视图态，不写入文档、不影响导出。
- **AC-046-05**：回归、门禁与实测。
  - doc-schema 变更只做加法，`check-doc-schema` 通过；未知节点原样保留。
  - 既有图片、表格、图表、导出、撤销、输入法测试全部通过；`tests/fixtures/editor/keymatrix.yaml` 若涉及 Tab/Enter 语义变化必须同步。
  - `just check`（含 `check-tokens`）、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-046` 全部通过。
  - 本 spec 第 6 节记录：各能力的交互说明、doc-schema 增量、导出前后对比、截图与证据路径。

## 6. 实施记录（实施者填写）

- 图片 NodeView 增加 25/50/75/100% 预设、左中右对齐和真实 `figcaption` 编辑入口。`widthPercent` 优先于历史 `width` 像素属性，窄视口由 `max-inline-size: 100%` 约束。
- 表格单元格 `colwidth` 通过 `data-colwidth="120,240"` 在 DOM 与 ProseMirror 之间往返，编辑器插件启用 `columnResizing({ handleWidth: 8 })`，拖拽手柄和长文本样式使用现有 design tokens。
- 图表预览复用已挂载的 SVG，新增按钮、`+/-/0` 快捷键、指针拖拽平移和双击复位，缩放状态只写入 NodeView DOM。
- doc-schema 仅新增 image 的 `widthPercent`、`align`、`caption` 及表格单元格 `colwidth` 可选属性。Markdown 导出追加图注文本，Typst 图片分支使用单列 grid 输出图注，投影会把 image caption 合并进 plain text 与 chunks。
- 证据：`just check`、`cargo nextest run -p lyo-core --no-fail-fast`（65/65）、`pnpm exec vitest run tests/editor.test.ts`（227/227）、`node scripts/harness/check-specs.mjs --verify-ac F-046`。浏览器截图和 `just verify` 由主控补跑。

### 主控审查与验收（2026-12-05）

**主控审查补丁（8 条）**

1. `packages/editor/src/editor.css`：新增 `.tableWrapper { max-inline-size: 100%; overflow-x: auto; }`——列宽插件的 `TableView` 会给表格包一层 wrapper，缺这条时宽表会把页面撑出横向滚动。`.column-resize-handle` 的背景改为 `var(--lyo-accent)`、`pointer-events` 改为 `none`（原实现用的 `--lyo-accent-primary` 并不存在，且插件靠 mousemove 的 clientX 判定拖拽起点，手柄拦截事件会让拖拽失效）。新增 `.resize-cursor { cursor: col-resize; }`。
2. `packages/editor/src/index.ts`：`columnResizing({ handleWidth: 8, defaultCellMinWidth: 0 })`——默认 100px 的最小列宽会给「未设列宽」的表加 `min-width`，把宽表推出正文列，违反「未设列宽保持现状」。
3. `packages/editor/src/LyoEditor.tsx`：缩放/平移只变换已渲染的 `<svg>`（原来变换预览容器会改变块布局盒、可能撑破正文列），并在写入 `innerHTML` 后立即 `applyViewport()`；预览态双击改为「已缩放才复位，否则进入分栏」，避免丢掉既有入口。
4. `packages/editor/src/schema.ts`：`image.parseDOM` 追加 `{ tag: "figure[data-type=image] > figcaption", ignore: true }`——截图复核时发现带图注的图片复制再粘贴会把 `figcaption` 的文字再解析成一个段落（图注已由 `getAttrs` 读入 attrs）。
5. `packages/editor/src/editor.css`：图注跟随图片对齐（`[data-align="left"]` → `text-align: start`，`[data-align="right"]` → `text-align: end`）。
6. `tests/diagrams.test.ts`：新增行为用例「zooms and pans the rendered SVG while keeping the block layout fixed」，替换 `tests/editor.test.ts` 里对源码字符串的断言。
7. `tests/editor.test.ts`：图注用例追加剪贴板重解析断言（`childCount === 1`、首个节点是 image、`attrs.caption` 保留）。
8. `crates/lyo-core/tests/f046_ac.rs`：Typst 用例重写为两个独立页面（标题完全相同）各应用一次更新，断言 `with_caption.len() > without_caption.len()`——原用例在同一页连续应用两次更新（属性冲突按 LWW 决胜，第二次的空图注可能落败），且 `assert_ne!` 会被 PDF 时间戳差异假通过。

**判别性测试**（均已验证「临时回退实现即失败」）

| 用例 | 回退后 |
| --- | --- |
| `tests/diagrams.test.ts` 图表缩放/平移/双击 | `expected 'translate(0px, 0px) scale(1)' to be ''` |
| `tests/editor.test.ts` 图注重解析 | 删掉 ignore 规则 → `1 failed | 225 skipped` |
| `crates/lyo-core/tests/f046_ac.rs` Typst 图注 | 首轮全量门禁即失败（`caption must reach the Typst output`） |

**门禁（主控复跑，全量）**：`just check` 全项 ok；`just verify` EXIT=0（check-harness 10 rules / Vitest 9 文件 362 passed / Rust nextest 89 passed 0 skipped / lyo-sim fuzz 5 passed / Vite build ok）；`node scripts/harness/check-specs.mjs --verify-ac F-046` → `check-specs: ok`。

**输入性能回归（`perf1.mjs`，300 节文档 1501 块 / 58626 字符 / 8209 节点，输入 40 字符，两次采样）**：script 8.32 / 8.43 ms 每字符、layout 1.40 / 1.45、style 0.80 / 0.75，LayoutCount 81 / RecalcStyleCount 57，输入 wall 510ms，滚动 avg 16.54–16.59 / p95 18.2–18.4 / max 18.7 ms，粘贴同步 224.7–248.6ms。与 F-043 验收基线（8.15–8.47 ms 每字符）持平，列宽插件与图片工具条不进入输入路径。启动 shell 92.2–109.1ms / FCP 116–140ms（本轮采样紧跟全量门禁，机器负载偏高；F-043 基线 79.5–85.4 / 104–108）。

**浏览器实测（无头 Chrome 1440×900@2x + CDP，preview 构建）**：17 项全部通过——图片离线渲染 + 初始图注 + 未选中时工具条隐藏 + 无游离图注段落；真实点击选中后出现 4 个宽度 + 3 个对齐 + 图注输入（`居中` `aria-pressed=true`）；50% → `inline-size: 50%`、图片 344px、容器仍 688px；右对齐生效；图注 `change` 更新且不撑出页面；取消选中后工具条隐藏；未拖拽表格 688px 且 `colwidth` 为空、`min-width: 0`；悬停列边框出现 8×48 手柄与 `resize-cursor`；真实鼠标拖拽 +120px → `colwidth` 349、`tableW` 仍 688px、无横向溢出；图表初始 `zoom 1` → 放大两次到 1.5（只变换 SVG，块宽仍 688px）→ 夹到 4 不溢出 → 拖拽平移 `translate(40px, 20px) scale(4)` 且保持预览态 → 复位回 1 → 默认缩放下双击进入分栏；深色主题下工具条/图注/手柄颜色均有定义；640×900 窄视口无横向溢出（表格 528px 在 wrapper 内滚动）。

**已知限制与观察**

- Escape 不会取消图片节点选中（工具条保持显示），点击别处才取消；属既有节点选中行为，记为观察项。
- 外部 HTML 若用不带 `data-type="image"` 的 `<figure>` 粘贴，图注文字仍会作为段落进入文档（ignore 规则只覆盖 `figure[data-type=image] > figcaption`）。
- 图片粘贴后节点处于选中态，此时再粘贴内容会替换该图片（ProseMirror 对 NodeSelection 的标准行为），实测脚本需先移动光标。
- 图表缩放/平移是纯视图态，不写入文档、不参与同步与导出；Typst 图注为单列 grid 输出。
- 截图与 CDP 场景脚本为临时产物（`/tmp/lyo-k-*.png`），未入库。
