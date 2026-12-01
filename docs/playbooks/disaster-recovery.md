# Playbook: 灾难恢复（从 Koofr 恢复至全新 VPS）

## 前置条件
- 新 VPS 已安装 Docker Compose、`rclone`、`restic`；
- 已备齐 Koofr WebDAV 凭据与 `RESTIC_PASSWORD`。

## 恢复步骤
1. 配置 `rclone` 远端 `koofr` 并验证连通：`rclone lsd koofr:/lyo/backup/restic`。
2. 查看最新可用快照：`restic -r rclone:koofr:/lyo/backup/restic snapshots`。
3. 恢复至临时目录：
   ```bash
   mkdir -p /tmp/lyo-restore
   restic -r rclone:koofr:/lyo/backup/restic restore latest --target /tmp/lyo-restore
   ```
4. 校验 SQLite 完整性：
   ```bash
   sqlite3 /tmp/lyo-restore/lyo-server.db "PRAGMA integrity_check;"
   ```
5. 停止旧服务（如有），将恢复后的数据库与 `blobs/` 目录移入服务数据卷，启动 `docker compose up -d`。
6. 执行健康检查与文档数/内容哈希抽样比对：`lyo-sync-server health --verify-blobs`。
7. 若 Koofr 追加日志通道有比最近一次 restic 快照更新的段文件，服务端启动后自动按 `device_id=server` 追平合并。
