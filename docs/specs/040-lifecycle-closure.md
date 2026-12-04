# Spec 040: 生命周期接线闭环（首次编辑可撤销 / 自动版本保留 / 回收站到期清理）

- **Feature**: `F-040`
- **阶段**: P3（主控诊断与实测 / GPT-6.2 Sol 实施）
- **状态**: ready
- **依赖**: F-039（输入路径性能）、F-003（回收站与版本存储）、F-024（撤销与键位）

## 1. 背景与根因（主控已实测）

2026-12-05 全量审计（`just verify` 全绿、321 Vitest / 81 Rust / 5 fuzz）后，主控用无头 Chrome + CDP 实测发现三处「库已实现但 App 未接线」或「行为缺陷」的闭环缺口。

### 1.1 新建页面的首次编辑永久不可撤销（真实缺陷，可复现）

实测（scene14/15/16，preview 走 `InMemoryHostBridge`）：

| 场景 | 操作 | 结果 |
|---|---|---|
| E1 | 新建页 → 输入 `A` → 2.5s → `B` → 2.5s → `C` → 连按 4 次 ⌘Z | 文本依次为 `AB` → `A` → `A` → `A`（**A 永远撤不掉**） |
| E2 | 空页空闲 2.5s → 输入 `A` → ⌘Z | 无效 |
| E3 | **已有内容**的页面重新打开 → 输入 `DA` → ⌘Z | 正常撤回到 `A` |
| 路径覆盖 | CDP `meta+z` / 合成 `meta+z` / `beforeinput historyUndo` / `ctrl+z` | 首次插入后**全部无效**（keydown 确实到达 `.ProseMirror`，`trusted:true`） |

相关代码：

- `packages/editor/src/index.ts:69-72`：`new UndoManager(doc, { mergeInterval: 0, excludeOriginPrefixes: ["sys:"] })`。
- `packages/editor/src/LyoEditor.tsx:1253-1263`（`runHistory`）、`:1334-1347`（keydown 拦截）、`:1553-1558`（`beforeinput` historyUndo/historyRedo）。
- 空 Loro 文档挂载时 loro-prosemirror `init()` 会做一次整档 `tr.replace`。

现有测试只覆盖**非空快照**（`tests/editor.test.ts` 的撤销用例），因此该缺陷未被门禁捕获。

**实施者必须先定位真实根因再修**（不要用「多点一次 undo」这类绕过）。允许的方向包括：让初始 hydration 落在被 `excludeOriginPrefixes` 排除的 origin 上、在首个本地变更前 `undoManager.clear()`/重置栈、修正 `mergeInterval` 语义等；**禁止**改用 ProseMirror history 插件、禁止让 Loro 以外的对象成为写者。

### 1.2 自动版本保留从未运行，且 UI 文案与事实不符

- `crates/lyo-core/src/storage.rs:1290` `create_revision(doc_id, reason)` 只有测试与手动路径调用；`packages/ui/src/index.tsx:1965` 是唯一的 `createRevision(docId, "manual")`。
- `crates/lyo-core/src/storage.rs:1560` `prune_revisions(doc_id, now_ms)` 已实现「48 小时内按小时桶、之后按天桶、90 天外删除、manual 与 `pre_*` 永不删」的策略，但**没有 Tauri 命令、没有桥方法、没有任何调用方**。
- `apps/lyo-app/src-tauri/src/lib.rs:746-752` `list_revisions` 无上限。
- 历史面板文案（`packages/ui/src/index.tsx:2044`）写「编辑会自动生成版本，也可手动创建。」——**当前是假的**。

### 1.3 30 天回收站清理未接线

`crates/lyo-core/src/storage.rs:720` `purge_expired_trash(now_ms, retention_days)` 已实现并注册为 Tauri 命令（`lib.rs:681-685`、`:1325`），桥方法 `purgeExpiredTrash(retentionDays)` 在 `packages/host-bridge/src/index.ts:149,304-305` 与 `memory.ts:593` 都存在，但**UI 从未调用** → 删除页永久堆积，PRD 的 30 天保留期形同虚设。

## 2. 目标

1. 新建（空）文档的**每一次**本地编辑都能被 ⌘Z 逐级撤销，行为与已有内容文档一致；远端导入仍然不可撤销。
2. 自动版本保留**真正运行**：编辑保存后按最小间隔产生 `auto` 版本，随后按既有策略 prune；历史面板显示版本来源，文案与事实一致。
3. 回收站到期清理**真正运行**：每次应用启动至少执行一次，且打开回收站时再执行一次。

## 3. 非目标

- 不改同步协议、存储格式、doc-schema。
- 不改 `prune_revisions` 既有保留策略的语义（小时桶/天桶/90 天/manual 与 `pre_*` 永不删）。
- 不改撤销的「仅本端」语义（远端更新不可撤销）。
- 不改 UI 视觉（不新增设计 token、不动 `packages/ui/src/ui.css` 的既有规则、不动侧栏叶子页圆点）。
- 不做版本 Diff 的新功能（沿用现有块级 Diff）。

## 4. 文件边界

允许修改：

- `packages/editor/src/index.ts`、`packages/editor/src/LyoEditor.tsx`（仅撤销相关）
- `crates/lyo-core/src/storage.rs`（新增自动版本 API；不得改既有签名语义）
- `apps/lyo-app/src-tauri/src/lib.rs`（命令注册与调用点）
- `packages/host-bridge/src/index.ts`、`packages/host-bridge/src/memory.ts`（桥方法与 in-memory 实现必须同步）
- `packages/ui/src/index.tsx`（历史面板文案/来源标签、回收站清理调用、版本列表上限）
- `tests/editor.test.ts`、`tests/app-shell.test.ts`、`crates/lyo-core/tests/*.rs`（**只增不删**）

禁止修改：`docs/roadmap/features.json`、`docs/PROGRESS.md`、其它 spec、`packages/editor/src/editor.css`、`packages/ui/src/ui.css`、`packages/design-tokens/tokens.json`、任何迁移测试与 Fuzz。

## 5. 验收标准

- **AC-040-01**：空文档首次编辑可撤销。
  - 挂载**空**文档（无快照 / 空快照，与新建页一致）后输入文本，⌘Z 必须回到空文档；⌘⇧Z 必须重做回来。
  - 多段编辑（间隔 > 2s）逐级可撤销：N 段编辑 → N 次 ⌘Z 依次回到空文档，不得出现「最后一段撤不掉」。
  - 已有内容文档的撤销/重做行为不变；远端导入的更新仍然不可撤销。
  - 撤销栈不得包含初始 hydration（撤销到空文档后再 ⌘Z 不得报错、不得把文档变成非法状态）。
  - 必须在 `tests/editor.test.ts` 新增回归用例，**同时覆盖空文档与非空文档**。
- **AC-040-02**：自动版本保留真正运行。
  - 保存路径（`apply_document_update_bytes` 之后，同一命令内）按最小间隔（默认 60 分钟，可用常量/配置）产生 `reason="auto"` 版本；同一文档在间隔内重复保存**不得**重复产生。
  - 产生 auto 版本后立即执行 `prune_revisions`，既有保留策略语义不变；`manual` 与 `pre_*` 永不被删。
  - `prune_revisions` 需暴露为 Tauri 命令 + 桥方法 + in-memory 实现（桥能力对等）。
  - `list_revisions` 必须有硬上限（建议 200）并在 UI 侧同样生效。
  - 历史面板必须显示版本来源（自动 / 手动 / 恢复前快照等），且空态与说明文案与实际行为一致（不得再声称未实现的能力）。
  - Rust 侧必须有新增单测：间隔内不重复产生、跨间隔产生、prune 后 manual/pre_* 仍在。
- **AC-040-03**：回收站到期清理被调度。
  - 应用启动后至少执行一次 `purgeExpiredTrash(30)`；打开回收站面板时再执行一次；执行后回收站列表与计数刷新。
  - 未到期条目不得被删；批量删除保护（bulk delete alert）语义不变。
  - 清理失败不得阻断启动或面板打开（错误可观测、不抛到渲染层）。
  - `tests/app-shell.test.ts` 必须有对应断言（启动调用 + 打开面板调用 + 列表刷新）。
- **AC-040-04**：回归与门禁。
  - 既有撤销、版本、回收站、批量删除保护、迁移与 Fuzz 测试全部通过。
  - `just check`、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-040` 全部通过。
  - 本 spec 第 6 节记录根因、修复方案与实测证据（空文档撤销的 before/after、auto 版本产生与 prune 的实际条数、回收站清理的调用点）。

## 6. 实施记录（实施者填写）

### AC-040-01

根因是空 Loro 根映射在 loro-prosemirror 的异步 `init()` 中通过整档 PM `replace` 初始化。该事务随后在 `updateLoroToPmState` 中以 `sys:init` 提交，UndoManager 按 `excludeOriginPrefixes: ["sys:"]` 排除它。首个用户编辑又复用了这次根初始化提交，因此首个字符所在的历史边界被吞掉。修复在首个本地文档变更进入 PM 状态前，以当前空 PM 状态完成一次独立根初始化，保留 `sys:init` 在撤销栈外，用户变更作为普通 Loro 本地操作进入 UndoManager。新增 `tests/editor.test.ts` 覆盖无快照、空快照和已有内容快照，实测三次间隔 2.5 秒输入 `ABC` 后连续撤销得到 `AB`、`A`、空文档，重做回到 `A`，已有内容场景的远端导入仍不可撤销。

### AC-040-02

保存命令对本地更新使用事务内的 `save_document_update`，按 60 分钟最小间隔创建 `reason="auto"` 版本，命令完成后立即调用既有 `prune_revisions`。Tauri 新增 `prune_revisions` 命令，HostBridge 与 InMemoryHostBridge 同步暴露，Rust `list_revisions` 和 UI 都限制 200 条。历史面板显示自动、手动和恢复前来源。`ac_040_02_auto_revision_interval_and_prune_preserve_anchors` 实测首次保存产生 1 条自动版本，同间隔保存不重复，跨间隔保存可继续生成，prune 后 `manual` 与 `pre_restore` 仍在。

主控审查补丁（2026-12-05）：`save_document_update` 与 `maybe_create_auto_revision_tx` 改为返回 `bool`（是否真的创建了自动版本），Tauri 保存命令只在创建了自动版本时调用 `prune_revisions`——原实现每次防抖保存都扫描版本表，与本 spec「产生 auto 版本后立即 prune」不符，且会把每条版本的 `snapshot` BLOB 读进内存；`prune_revisions` 的查询同时收窄为 `rev_id,reason,created_at`，不再读取快照/frontiers/title。测试补强：原用例第三次保存复用了与第二次完全相同的 update（内容无变化 → `changed=false` → 不会产生自动版本），「跨间隔产生」实际未被验证；现改为插入新内容后再保存，并断言返回 `true` 且 auto 版本数为 2。

### AC-040-03

应用启动 effect 调用 `purgeExpiredTrash(30)`，打开回收站面板时再次调用并刷新树、回收站和计数。调用通过 `catch(report)` 观测错误，不阻断渲染。新增 `tests/app-shell.test.ts` 的 AC-040-03 断言覆盖启动调用、打开面板调用和空态刷新。既有 core 到期与未到期、批量删除保护测试继续通过。

### AC-040-04

主控复跑全量门禁：`just check` 退出码 0；`just verify` 退出码 0（9 个 Vitest 文件 **325 passed**、Rust nextest **82 passed / 0 skipped**、lyo-sim fuzz **5 passed**、check-tokens / check-specs / check-startup-imports / check-harness 全绿、Vite build 通过）；`node scripts/harness/check-specs.mjs --verify-ac F-040` → `check-specs: ok`。已生成并校验 specta bindings（`check-bindings: ok`）。

运行时实测（无头 Chrome + CDP，preview 走 `InMemoryHostBridge`）：

| 场景 | 改前 | 改后 |
|---|---|---|
| 新建页输入 `A`→2.5s→`B`→2.5s→`C`，连按 4 次 ⌘Z | `AB` / `A` / `A` / `A`（A 永远撤不掉） | `AB` / `A` / `""` / `""`（第 4 次为空栈 no-op，文档合法） |
| 空页空闲 2.5s 后输入 `A` 再 ⌘Z | 无效 | 回到空文档 |
| 新建页 `A`、`B` 后 undo×2 + redo×2 | — | `A` / `""` / `A` / `AB`（重做位置正确） |
| 已有内容页重新打开后首次编辑 | 可撤销 | 仍可撤销（本会话之前的编辑不在栈内，符合「仅本端」语义） |
| 启动耗时 | shell ≈87ms / FCP ≈112ms | shell 73–81ms / FCP 92–104ms（启动 purge 未拖慢首屏） |

`preview` 限制：`InMemoryHostBridge` 不产生自动版本，历史面板在 preview 恒为空；自动版本与 prune 的行为由 Rust 单测覆盖。
