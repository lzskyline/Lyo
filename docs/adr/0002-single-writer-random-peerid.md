# ADR-0002: 前端 LoroDoc 单一写者与随机 PeerID

- **状态**：已采纳（待 P0.5 Spike ① 实测验证 `loro-prosemirror` 细节）
- **决策**：
  1. 已打开文档的 `LoroDoc` 只在前端 WASM 中产生写操作，通过二进制 IPC 发送增量 update 给 Rust `lyo-core` import 与持久化；未打开文档（后台同步/导入/恢复）由 Rust 直接操作；前端打开期间收到远端 update 时由 Rust 转发前端 import。
  2. `PeerID` 每次会话随机生成，永不持久化、永不复用。
  3. `loro`（crate）与 `loro-crdt`（npm）锁定同一精确版本（当前 `1.19.1`），由 `check-deps` 机械校验。
  4. 编辑器禁用 ProseMirror 内置 `history`，改用 Loro `UndoManager`，保证只撤销本机当前会话修改。
- **理由**：彻底规避跨进程双写导致同一 `PeerID` 产生分叉冲突或历史污染。
