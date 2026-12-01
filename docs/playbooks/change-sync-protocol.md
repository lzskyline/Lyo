# Playbook: 修改同步协议

1. 仅允许向后兼容扩展或递增 `protocol_version`；若涉及 `min_client_version` 调整，更新 `docs/adr/0005-dual-channel-sync.md`。
2. 同步修改 `crates/lyo-sync-proto`，确保客户端（`lyo-core`）与服务端（`lyo-sync-server`）共享同一结构体与编解码。
3. 保持 `batch_id` 幂等、先传 blob 后传引用、Koofr 设备目录隔离写原则。
4. 在 `crates/lyo-sim` 增加新旧版本互通与双通道收敛回归，运行 `just fuzz-sync`。
5. 按高风险路径要求完成异构审查并在提交附带 `Risk-Review:` trailer。
