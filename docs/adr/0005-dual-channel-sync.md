# ADR-0005: 双通道同步（VPS seq 日志 + Koofr 追加日志）与纯 CLI 服务端

- **状态**：已采纳
- **决策**：
  1. 同步状态机与传输层通过 `Transport` trait 解耦，支持 `crates/lyo-sim` 确定性多端仿真。
  2. VPS 主通道提供秒级 WebSocket/HTTP 增量同步（不可变 `updates` 日志 + 全局单调 `seq`），`lyo-sync-server` 不设 Web 管理界面，仅提供纯 CLI（`account register`、`device add/list/revoke`、`serve` 等）。
  3. Koofr WebDAV 作为分钟级降级与冗余通道：每台设备与 VPS 均只写各自目录的不可变 `.lseg` 段文件（先 `.tmp` 再 `MOVE`），彻底杜绝 WebDAV 写冲突。
- **理由**：兼顾秒级同步体验、VPS 宕机不中断同步，以及零 Web 运维负担。
