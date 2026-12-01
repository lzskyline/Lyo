# ADR-0002: 前端 LoroDoc 单一写者与随机 PeerID

- **状态**：已锁定（P0.5 Spike ① 验证通过）
- **决策**：
  1. 已打开文档的 `LoroDoc` 只在前端 WASM 中产生写操作，通过二进制 IPC 发送增量 update 给 Rust `lyo-core` import 与持久化；未打开文档（后台同步/导入/恢复）由 Rust 直接操作；前端打开期间收到远端 update 时由 Rust 转发前端 import。
  2. `PeerID` 每次会话随机生成，永不持久化、不复用。
  3. `loro`（crate）与 `loro-crdt`（npm）锁定同一精确版本 `1.19.1`，由 `check-deps` 机械校验。
  4. 编辑器采用 `loro-prosemirror 0.4.4` + `prosemirror-tables`（`fixTables` 双轮规范化）+ `ImeRemoteUpdateQueue`（IME 组合期间暂缓远端 update）+ `unknown_block` 适配保留；禁用 ProseMirror 内置 `history`，改用 Loro `UndoManager`。
- **Spike ① 实测证据**（`tests/spikes.test.ts`，`AC-002-01`）：
  - 200 组随机并发合并/拆分/增删行列表格操作，经 ≤ 2 轮 `fixTables` 规范化后收敛率 **200/200 (100%)** 且 `doc.check()` 全部通过；
  - Loro `UndoManager` 撤销仅回滚本机 peer 修改，远端内容 100% 保留；
  - 未知节点 `future_widget` 经 Loro 更新往返映射为 `unknown_block`，原始 attrs/payload 完整保留；
  - IME 组合态暂缓远端 update 并在 `compositionend` 原子合入；
  - 15 KB + 5 张表连续写入事务 P95 **0.007 ms**（预算 ≤ 8 ms）。
