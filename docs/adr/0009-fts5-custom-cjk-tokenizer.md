# ADR-0009: FTS5 自定义中文分词器（单字 + jieba 同位）

- **状态**：已采纳（待 P0.5 Spike ④ 实测验证 FFI 注册、1–2 字召回与万篇延迟）
- **决策**：基于 `rusqlite` bundled SQLite 注册 Rust 实现的 FTS5 自定义分词器：CJK 连续字符输出逐字单字 token + `jieba-rs` 搜索模式同位词 token（`FTS5_TOKEN_COLOCATED`），西文小写词支持前缀匹配；表中保留原文供 `snippet()` 生成高亮片段；排序采用 bm25（标题 ×5 + 最近访问加权）。
- **退路**：若 Spike ④ 跨平台 FFI 注册不可行，改用 SQLite 内置 `trigram` 分词器，并对 <3 字查询走投影表 `instr` 扫描加缓存。
