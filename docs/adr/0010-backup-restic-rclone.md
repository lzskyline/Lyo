# ADR-0010: 容灾备份采用 restic + rclone

- **状态**：已采纳
- **决策**：VPS 端每小时执行 SQLite `VACUUM INTO` + `PRAGMA integrity_check`，随后由 `restic`（经 `rclone` Koofr 后端）做加密去重快照（`--keep-hourly 48 --keep-daily 30 --keep-weekly 12 --keep-monthly 24`）；增量 Markdown 镜像由 `lyo-sync-server` 生成并用 `rclone sync --backup-dir` 同步至 Koofr。每周执行 `restic check` 与自动空库恢复演练。
- **理由**：不重复造加密增量备份轮子，确保灾难恢复可演练、可验证。
