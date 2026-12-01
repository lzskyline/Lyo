# ADR-0009: FTS5 中文搜索采用 bundled Trigram + 精确子串回退（零 unsafe）

- **状态**：已锁定（P0.5 Spike ④ 验证通过，采纳预置退路方案）
- **决策**：基于 `rusqlite 0.43.0`（bundled SQLite）使用内置 `fts5(..., tokenize='trigram')` 配合 `jieba-rs 0.11.0` 分词与 1–2 字短查询精确子串扫描，放弃需要手写 `unsafe` C 回调 FFI 的自定义分词器。
- **理由**：`rusqlite 0.43` 未提供安全注册自定义 FTS5 C 分词器回调的封装，强行编写跨平台（macOS/Windows/Android）C FFI 回调会引入违背零崩溃红线的 `unsafe` 维护面；而预置退路在 10,000 篇规模下实测延迟远低于 30 ms 红线且保持 100% 零 `unsafe`。
- **Spike ④ 实测证据**（`crates/lyo-core/tests/spike_verification.rs`，`AC-002-04`）：
  - 10,000 篇合成中文文档语料库，50 次混合查询（1 字、2 字、3 字、子串、西文前缀）：召回率 **5/5 (100%)**，P95 延迟 **8.043 ms**（预算 ≤ 30 ms）；
  - 原文片段高亮返回连续 `<b>中文</b>`，无分词切碎现象。
- **P1 生产优化要求（`F-004`）**：≥3 字查询直接走 FTS5 `doc_fts MATCH` + `bm25()`（标题权重 ×5 + 最近访问加权），仅 <3 字短查询走投影表精确子串扫描，并输出以命中位置为中心的定长窗口摘要。
