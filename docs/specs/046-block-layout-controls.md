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

（待填）
