# Spec 027: 去掉提示框灯泡图标（Phase E）

- **Feature**: `F-027`
- **阶段**: P3（Opus 5.5 主控设计 / GPT-6.2 Sol 实施）
- **状态**: 已完成
- **依赖**: F-026

## 1. 背景与目标

用户 2026-12-04 反馈：「灯泡图标这个功能可以直接去掉」。提示框（callout）目前由 `packages/editor/src/calloutView.ts` 渲染一个不可编辑的 `.lyo-callout__icon`（默认 💡，读取 `attrs.icon`），CSS 为它预留 44px 左侧内边距。

目标：提示框只保留色调背景与描边，不再显示任何图标，正文左右内边距对称。

## 2. 非目标

- 不改 `schema.json` / `schema.ts`：`icon` 属性保留（Schema 只做加法演进，旧文档和导入的 `data-icon` 原样保留，只是不渲染）。
- 不改 Rust 导出/导入（Markdown `> [!NOTE]`、Typst 本就不输出图标）。
- 不改 F-026 的 IME 容器保护守卫（`protectCompositionContainers`）与 callout NodeView 的 `contentDOM` 结构。

## 3. 设计

- `calloutView.ts`：删除 icon 元素及其 `ignoreMutation` 分支；`dom` 只包含 `contentDOM`（`.lyo-callout__body`）。保留 tone 同步。
- `editor.css`：删除 `.lyo-callout__icon` 规则；`[data-type="callout"]` 的 `padding` 改为对称的 token 值（如 `var(--lyo-space-3) var(--lyo-space-4)`），不再出现 `44px`。
- 检查 `schema.ts` 的 `toDOM`/CSS 是否还有 `data-icon` / `::before` 生成图标，若有则不再渲染（`data-icon` 属性可保留在 DOM 上用于往返）。
- 测试：更新 `tests/editor.test.ts` 中对 `.lyo-callout__icon`/💡 的断言。

## 4. 文件边界

`packages/editor/src/calloutView.ts`、`packages/editor/src/editor.css`、`packages/editor/src/schema.ts`（仅 toDOM 展示相关，若需要）、`tests/editor.test.ts`、本 spec 第 6 节。

## 5. 验收标准

- **AC-027-01**：插入提示框（斜杠菜单或带 `icon: "📌"` 的已有文档）后，编辑区 DOM 中不存在 `.lyo-callout__icon`，提示框内无任何图标字符或 `::before` 生成内容；`icon` 属性在文档模型中原样保留。
- **AC-027-02**：F-026 的 IME 容器保护回归（四类容器组合输入、被拍平的提示框修复）仍通过；提示框正文左右内边距相等且只引用 `--lyo-*` token。
- **AC-027-03**：`just verify` 通过；`node scripts/harness/check-specs.mjs --verify-ac F-027` 与 `--verify-ac F-026` 通过。

## 6. 实施记录（实施者填写）

- **AC-027-01** 删除提示框 NodeView 的图标元素与相关 mutation 分支，保留正文容器与色调。测试覆盖斜杠菜单新建、旧快照的 `icon: "📌"` 及 HTML `data-icon` 往返，并检查提示框无图标节点或 CSS 生成图标。
- **AC-027-02** 使用 `var(--lyo-space-3) var(--lyo-space-4)` 设置对称内边距。四类容器的中文组合输入和提示框被拍平后的修复继续由 F-026 用例覆盖。
- **AC-027-03** `just check`、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-027` 与 `node scripts/harness/check-specs.mjs --verify-ac F-026` 均通过。完整门禁包含 222 项 Vitest、74 项 Rust 测试、5 项同步模糊测试、10 项 harness 规则及其夹具和 Vite 生产构建。

