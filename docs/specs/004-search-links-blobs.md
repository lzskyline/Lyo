# Spec 004: `lyo-core` 中文 FTS5 全文搜索、双链索引、AI 语义分块预留与 CAS 附件库

- **Feature**: `F-004`
- **Phase**: `P1`
- **状态**: `done`

## 1. 目标
在 `crates/lyo-core` 中将 Spike ④ 结论（ADR-0009）升级为生产级全库检索，并补齐双链/反链与大纲提取、未来 AI 语义分块增量投影、SHA-256 内容寻址附件库（CAS）以及 SQLite 图表 SVG 持久化缓存，全量接入 `VaultStorage` 与 `rebuild_projections()`。

## 2. 非目标
- 不在本任务中接入 LLM 或写入真实向量（`chunks.embedding` 保持 `NULL` 预留）。
- 不在本任务中上传 blob 到远端网络（仅维护本地落盘与 `uploaded_vps` / `uploaded_koofr` 状态位）。

## 3. 接口契约（`crates/lyo-core`）
1. **生产级中文全文搜索（`src/search.rs` + `src/storage.rs`）**：
   - 将 `VaultStorage` 的 `doc_fts` 升级为 `tokenize='trigram'`（安全幂等迁移 `db_schema_version = 3`，保留 `tests/fixtures/db-versions/v1.sqlite` 跨版本升级通过）。
   - `VaultStorage::search_pages(&self, query: &str, limit: usize, include_deleted: bool) -> Result<Vec<PageSearchHit>>`：
     - ≥ 3 字符查询优先走 `doc_fts MATCH` 索引候选集，按标题权重 ×5 + 正文命中 + 最近访问时间（`opened_at`）综合打分排序；
     - 1–2 字符短查询走 `page_index` 精确大小写无关子串检索（100% 召回），同样应用标题 ×5 与最近访问加权；
     - 默认过滤已软删除页面（`deleted_at IS NULL`）；
     - 生成以首次命中位置为中心的定长窗口原文高亮片段（`<b>...</b>`，±60 字符，前后超长补 `…`）。
2. **双链、反链与大纲提取（`src/projection.rs` + `src/storage.rs`）**：
   - 同时支持从纯文本 `[[doc_id|anchor]]` / `[[doc_id#heading|anchor]]` 以及结构化文档 AST 中的 `page_mention` 标记提取链接到 `links(src, dst, anchor)`。
   - `VaultStorage::list_backlinks(&self, target_doc_id: &str) -> Result<Vec<BacklinkEntry>>`（含来源 `doc_id`、来源标题、`anchor`、上下文摘要）。
   - `VaultStorage::list_outgoing_links(&self, source_doc_id: &str) -> Result<Vec<LinkEntry>>`。
   - `VaultStorage::extract_outline(&self, doc_id: &str) -> Result<Vec<OutlineItem>>`（从文档标题块或 Markdown 标题行提取 H1–H4 级大纲与稳定锚点 ID）。
3. **AI 语义分块预留（`src/projection.rs`）**：
   - 按标题层级将文档切分为语义块，写入 `chunks(chunk_id, doc_id, heading_path, ord, text, hash, embedding)`（如 `heading_path = "总览 > 同步设计"`，`hash = sha256(heading_path + "\n" + text)`，`embedding = NULL`）。
   - 增量更新时复用未变更 `hash` 的既有分块（避免未来重复计算向量），且 `rebuild_projections()` 重建结果完全一致。
   - 提供 `VaultStorage::list_doc_chunks(&self, doc_id: &str) -> Result<Vec<DocChunk>>`。
4. **SHA-256 CAS 附件库与图表 SVG 缓存（`src/blobs.rs` + `src/storage.rs`）**：
   - `BlobStore::new(blobs_root: PathBuf)`（布局 `blobs/<sha256[0..2]>/<sha256>`，不可变内容寻址）：
     - `VaultStorage::put_blob(&self, blobs_root: &Path, bytes: &[u8], mime: &str, width: Option<u32>, height: Option<u32>) -> Result<BlobMeta>`：计算 SHA-256 去重，原子写入（`.tmp` → `rename`），单事务写入 `blobs` 表；
     - `VaultStorage::get_blob(&self, blobs_root: &Path, sha256: &str) -> Result<Vec<u8>>`：读取并重新校验 SHA-256，内容损坏返回 `CoreError::ChecksumMismatch`；
     - `list_pending_blob_uploads(&self, channel: &str)` / `mark_blob_uploaded(&self, sha256: &str, channel: &str)`。
   - 图表 SVG 持久化缓存：
     - `VaultStorage::get_diagram_svg(&self, cache_key: &str) -> Result<Option<String>>`（命中并刷新 `last_used_at`）；
     - `VaultStorage::put_diagram_svg(&self, cache_key: &str, engine: &str, svg: &str) -> Result<()>`；
     - `VaultStorage::prune_diagram_cache(&self, max_entries: usize) -> Result<usize>`（LRU 淘汰）。

## 4. 文件边界
- 改动限于：`crates/lyo-core/src/{lib,storage,search,projection,blobs}.rs`、`crates/lyo-core/tests/`，以及 `lefthook.yml` 与 `scripts/harness/check-harness.mjs` 2 处极小门禁修补（移除 `feature-done` 的 `|| true` 吞错，并使 `check-harness` 校验 `commit-msg` 不受残留 `.git/COMMIT_EDITMSG` 干扰）。
- 严禁修改 `docs/`、`AGENTS.md`、`packages/`、`apps/`。

## 5. 失败模式与安全边界
- 零 `unwrap`/`expect`/`panic`/`indexing_slicing`/`unsafe`。
- `get_blob` 严禁路径穿越（校验 `sha256` 为 64 位小写 hex）；磁盘字节篡改必须返回 `CoreError::ChecksumMismatch`。

## 6. 性能影响
- 10,000 篇文档搜索 P95 ≤ 30 ms；缓存命中读取 SVG ≤ 5 ms。

## 7. 验收条款（Acceptance Criteria）
| 编号 | 验收标准 | 测试层级 |
|---|---|---|
| `AC-004-01` | `VaultStorage::search_pages` 支持 1–2 字与 ≥3 字中文/西文 100% 召回、标题 ×5 与最近访问加权排序、默认排除回收站、窗口原文 `<b>` 高亮，且 10,000 篇查询 P95 ≤ 30 ms | unit |
| `AC-004-02` | 双链/反链（`[[doc_id#anchor]]` 与结构化 `page_mention`）和大纲 TOC 提取正确，与 `rebuild_projections()` 结果 100% 一致 | unit |
| `AC-004-03` | 语义分块正确生成带 `heading_path` 与 SHA-256 `hash` 的 `chunks` 记录，增量更新跳过未变更分块，且 `rebuild_projections()` 结果一致 | unit |
| `AC-004-04` | CAS 附件库支持 SHA-256 去重、原子写入、防路径穿越、篡改 `ChecksumMismatch` 拦截与通道上传标记；图表 SVG 缓存读写与 LRU 淘汰正常且命中 ≤ 5 ms | unit |
