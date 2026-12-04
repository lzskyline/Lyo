# Spec 042: 保存路径与页树加载性能

- **Feature**: `F-042`
- **阶段**: P3（主控诊断 / GPT-6.2 Sol 实施）
- **状态**: ready
- **依赖**: F-040（自动版本与回收站清理已接线，避免互相覆盖保存路径）、F-007（保存队列）、F-003（页树与回收站）

## 1. 背景与根因（主控已核实）

审计（CPU profile + 代码走查）确认保存与页树加载存在机械性浪费：

| # | 位置 | 问题 |
|---|---|---|
| 1 | `crates/lyo-core/src/projection.rs:207` `extract_outline` | 每次保存都 `load_loro` + `get_deep_value().to_json_value()` 全量解析；由 `packages/ui/src/index.tsx:425` `refreshContext` 触发 |
| 2 | `packages/ui/src/index.tsx:478` 持久回调 | 无条件 `remember(...)` + `refreshContext()` + `getVaultStatus()`；`remember`（`:444`）把整篇转义纯文本（60–100KB）写入 first-paint 缓存 |
| 3 | `apps/lyo-app/src-tauri/src/lib.rs:840` `save_first_paint_cache` | 每次保存持锁写 60–100KB，且只读一次（`:851`） |
| 4 | `packages/ui/src/index.tsx:407` `refresh()` | 每次 openPage / runSync 发 6 个桥调用 |
| 5 | `crates/lyo-core/src/storage.rs:864` `list_recent` | 调全量 `list_tree()`（`:835`）+ 每节点 `page_entry`（`:1741`，回收站条目再 +1 次 `:2063`）；`list_trash`（`:849`）同样全量 |
| 6 | `crates/lyo-core/src/storage.rs:2217` `links` | 主键 `(src,dst,anchor)` 缺 `dst` 索引；`projection.rs:176` 的 `WHERE l.dst=?1` 全表扫并取整篇 `plain_text` |
| 7 | `crates/lyo-core/src/storage.rs:2240` `chunks` | 缺 `doc_id` 索引（4 处按 `doc_id` 过滤，且带 `embedding BLOB`） |
| 8 | `crates/lyo-core/src/projection.rs:430` `backlink_context` | 反向 + 正向两趟全文字符扫描 |

## 2. 目标

在不改变任何对外行为与数据语义的前提下，消除上述浪费：保存路径的重复计算与重复写盘、页树/最近/回收站的过量查询、两条缺失索引。

## 3. 非目标

- 不改同步协议、存储格式语义、doc-schema。
- 不改 UI 视觉与交互。
- 不做缓存失效策略的重新设计（只允许「内容未变则跳过」这类可证明安全的短路）。
- 不删除任何迁移测试或 Fuzz。

## 4. 文件边界

允许修改：

- `crates/lyo-core/src/storage.rs`、`crates/lyo-core/src/projection.rs`（查询与迁移；**迁移只做加法**）
- `apps/lyo-app/src-tauri/src/lib.rs`（命令层短路与缓存写入条件）
- `packages/ui/src/index.tsx`、`packages/ui/src/document-save.ts`（调用层去重）
- `packages/host-bridge/src/{index,memory}.ts`（仅当签名变化，两端必须同步）
- `tests/app-shell.test.ts`、`crates/lyo-core/tests/*.rs`（**只增不删**）

禁止修改：`docs/roadmap/features.json`、`docs/PROGRESS.md`、其它 spec、`packages/editor/**`、`packages/ui/src/ui.css`、任何既有迁移的删除或改写。

## 5. 验收标准

- **AC-042-01**：保存后刷新短路。
  - 文档内容未变（以 `content_hash` / 等价可证明依据判定）时，不得重算 outline、backlinks、vault status，也不得重写 first-paint 缓存。
  - 内容变化时行为与现在一致（outline / 反向链接 / 回收站计数 / 状态都必须最新）。
  - 短路判定必须基于**已持久化内容**而非内存态，且不得引入「读到旧值」的窗口。
  - `list_recent` / `list_trash` 必须走限量 SQL（`ORDER BY … LIMIT`），不得再全量 `list_tree()` + 逐页 `page_entry`；返回结果与现在等价（同样的排序、同样的字段、同样的回收站语义）。
  - `refresh()` 的桥调用次数在「无变化」场景下降到 ≤1 次（记录前后对比）。
- **AC-042-02**：缺失索引补齐（加法迁移）。
  - 为 `links(dst)`（必要时 `(dst,src)`）与 `chunks(doc_id)` 新增索引，走既有迁移机制，**只做加法**；既有迁移测试与 Fuzz 全部保留并通过。
  - 迁移必须可重入（重复打开库不报错）。
  - 新增 Rust 测试证明反向链接查询与 chunk 查询在新索引下结果不变。
- **AC-042-03**：无行为回退。
  - 保存、版本、回收站、恢复、搜索、反向链接、导入导出、批量删除保护的既有测试全部通过。
  - 零丢数红线：生产路径不得出现 `unwrap` / `expect` / `panic` / `indexing_slicing`；所有写操作仍在 SQLite 事务内。
- **AC-042-04**：回归、门禁与实测。
  - `just check`、`just verify`、`node scripts/harness/check-specs.mjs --verify-ac F-042` 全部通过。
  - 本 spec 第 6 节记录：保存路径在「连续保存 20 次」下的桥调用次数与耗时前后对比、`list_recent` / `list_trash` 在 300 页库下的耗时前后对比、迁移前后 `EXPLAIN QUERY PLAN` 变化、证据路径。

## 6. 实施记录（实施者填写）

（待填）
