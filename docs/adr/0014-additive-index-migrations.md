# ADR-0014 Additive index migrations

## 背景

`links(dst)` 与 `chunks(doc_id)` 是保存后投影查询的稳定过滤列。缺少索引会让反向链接和语义分块查询扫描整张衍生表。

## 决策

数据库迁移只新增 `idx_links_dst`、`idx_chunks_doc_id` 以及页索引查询所需的 `page_index.node_id` 列。迁移使用 `CREATE INDEX IF NOT EXISTS` 与幂等列补齐，重复打开数据库不会报错。迁移前继续保留 `pre_migration` 快照。

## 后果

已有数据与查询语义保持不变，反向链接和 chunk 查询可以使用覆盖过滤列的 B-tree 索引。页树节点标识写入衍生的 `page_index`，最近与回收站列表可以直接执行带排序和 LIMIT 的 SQL。

## 不变量

- 迁移只做加法，不删除或改写既有迁移。
- `page_index`、`links`、`chunks` 仍可由 `rebuild_projections()` 确定性重建。
- 所有写入继续在 SQLite 事务中完成，WAL、FULL synchronous、foreign keys、busy timeout 与 `pre_migration` 快照规则保持有效。
