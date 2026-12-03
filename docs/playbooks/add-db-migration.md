# Playbook: 新增 SQLite 数据库迁移

1. 编写幂等 SQL 迁移脚本，递增 `db_schema_version`；迁移执行前必须先生成 `pre_migration` 本地快照。
2. 保留上一个版本的冻结样本库于 `tests/fixtures/db-versions/v<n-1>.sqlite`。
3. 在 `crates/lyo-core` 迁移测试中覆盖所有历史冻结库升级至最新，执行 `PRAGMA integrity_check` 与 `rebuild_projections()` 比对内容哈希。
4. 涉及零丢数核心表变更时，按 Harness §7.3 附带 `Risk-Review:` trailer 并更新相关 ADR。
5. 跑通 `just test` 与 `just verify-recovery`。
