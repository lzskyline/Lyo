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

（待填）
