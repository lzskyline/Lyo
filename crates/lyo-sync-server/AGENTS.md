# crates/lyo-sync-server — 领域规范

本 crate 为自建 VPS 同步与备份服务端（Axum + SQLite WAL + 纯 CLI，**无 Web 管理台**）。

## 硬约束
1. **纯 CLI 运维**：不开发复杂 Web 后台；账号初始化与设备管理只通过 CLI 完成（`account register`、`device add/list/revoke`、`serve`、`backup`、`health`）。
2. **不可变追加日志**：`updates` 日志只追加、不修改；按 `batch_id` 幂等去重，重复推送返回既有 `seq`；原始 updates 至少保留 90 天。
3. **版本闸门与安全**：鉴权 token 仅存 Argon2 哈希，禁止匿名访问；握手校验 `min_client_version`，旧客户端仅允许拉取、拒绝推送；日志严禁打印 token 或文档正文。
4. **零 Panic**：生产路径禁用 `unwrap`/`expect`/`panic`/`indexing_slicing`。
5. **原子备份与对等写入**：WebDAV/Koofr 写入必须先传 `.tmp-<uuid>` 再 `MOVE`；本地快照必须先 `VACUUM INTO` + `PRAGMA integrity_check` 再交由 restic。
6. **复用核心库**：文档合并与 Markdown 镜像序列化必须复用 `lyo-core` 与 `lyo-sync-proto`，禁止复制逻辑。
