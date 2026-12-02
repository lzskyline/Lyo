# ADR-0005: 双通道同步（VPS seq 日志 + Koofr 追加日志）与纯 CLI 服务端

- **状态**：已采纳（`F-011` 纯 CLI 服务端与 `F-012` 双通道同步引擎、Koofr `.lseg`/`.lckp`/`cursors.json` 追加日志及 `lyo-sim` 8 不变量 Fuzzing 已全部落地）
- **决策**：
  1. 同步状态机与传输层通过 `SyncTransport` / `WebDavClient` trait 解耦，`lyo-core` 零网络运行时依赖，支持 `crates/lyo-sim` 确定性多端仿真。
  2. VPS 主通道提供秒级 WebSocket/HTTP 增量同步（不可变 `updates` 日志 + SQLite 触发器防改删 + 全局单调 `seq`），`lyo-sync-server` 不设 Web 管理界面，仅提供纯 CLI（`account register`、`device add/list/revoke`、`serve`、`backup-mirror`、`health`）。
  3. Koofr WebDAV 作为分钟级降级与冗余通道：每台设备与 VPS（`device_id=server`）均只写各自目录的不可变 `.lseg`（zstd + 32B SHA-256 尾校验）与 `.lckp` 检查点（先 `.tmp` + `HEAD` 校验再 `MOVE` + `HEAD` 校验）以及属主 `cursors.json`，彻底杜绝 WebDAV 写冲突；`sync_cursors` 强制数字单调不回退。
  4. **服务端、协议与仿真核心依赖（已通过 `cargo-deny` 审计）**：`axum 0.8`（含 `ws`）、`tokio 1`、`argon2 0.5`（配对码与 256-bit `OsRng` 设备 Token 仅存 Argon2id 哈希且校验走 `spawn_blocking`）、`rand 0.8`、`base64 0.22`、`futures-util 0.3`、`proptest`（仅 `lyo-sim` 测试依赖）。
- **理由**：兼顾秒级同步体验、VPS 宕机不中断同步，以及零 Web 运维负担。
