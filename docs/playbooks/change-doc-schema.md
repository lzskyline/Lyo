# Playbook: 演进 doc-schema

1. 只允许加法变更（新增节点、新增可选属性、新增枚举值）；禁止改名或删除既有节点与必填字段。
2. 如为不兼容演进，递增 `schema_version` 并更新 `docs/adr/0003-doc-schema-single-source.md` 与 `docs/adr/0006-schema-version-gate-unknown-block.md`。
3. 运行 `just gen-schema`，确认 `check-doc-schema` 通过。
4. 补充 N-1 兼容测试：确认旧版快照可正常读取，新版未知节点在旧版模型下经 `unknown_block` 原样保留。
5. 同步更新 `crates/lyo-sim` 混跑版本矩阵，跑通 `just fuzz-sync` 与 `just verify`。
