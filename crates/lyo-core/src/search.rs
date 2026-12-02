//! Offline CJK search primitives used by the core projection.
//!
//! SQLite 3.51 (the bundled version selected by rusqlite 0.43) exposes the
//! FTS5 engine, but rusqlite does not expose a safe registration API for an
//! application tokenizer. The spike therefore uses a deterministic fallback
//! that keeps an FTS5 index for candidate ranking and performs an exact
//! `instr` check against the original text for recall.

use std::collections::HashSet;
use std::time::Instant;

use jieba_rs::Jieba;
use rusqlite::{params, Connection, OptionalExtension};

use crate::storage::VaultStorage;
use crate::CoreError;
use crate::Result as CoreResult;

/// The tokenizer strategy selected by the spike.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenizerMode {
    /// The rusqlite FTS5 C API is not exposed safely, so the index uses the
    /// trigram-equivalent exact substring fallback described in ADR-0009.
    TrigramFallback,
}

/// A single search result with a snippet generated from the original text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchHit {
    pub id: i64,
    pub title: String,
    pub snippet: String,
}

/// A page returned by the vault search API.
#[derive(Debug, Clone, PartialEq)]
pub struct PageSearchHit {
    pub doc_id: String,
    pub title: String,
    pub snippet: String,
    pub score: f64,
    pub opened_at: Option<i64>,
    pub deleted_at: Option<i64>,
}

/// Search errors returned by the reusable index primitive.
#[derive(Debug, thiserror::Error)]
pub enum SearchError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("query must contain at least one non-whitespace character")]
    EmptyQuery,
    #[error("result limit must be greater than zero")]
    InvalidLimit,
}

/// An in-process, bundled-SQLite FTS5 index.
pub struct CjkSearchIndex {
    connection: Connection,
    jieba: Jieba,
    mode: TokenizerMode,
}

impl CjkSearchIndex {
    /// Open an isolated bundled SQLite database and create the FTS5 schema.
    pub fn in_memory() -> Result<Self, SearchError> {
        let connection = Connection::open_in_memory()?;
        connection.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=FULL;
             PRAGMA foreign_keys=ON;
             PRAGMA busy_timeout=5000;
             CREATE TABLE documents (
                 id INTEGER PRIMARY KEY,
                 title TEXT NOT NULL,
                 body TEXT NOT NULL
             );
             CREATE VIRTUAL TABLE doc_fts USING fts5(
                 title,
                 body,
                 content='documents',
                 content_rowid='id',
                 tokenize='trigram'
             );",
        )?;
        Ok(Self {
            connection,
            jieba: Jieba::new(),
            mode: TokenizerMode::TrigramFallback,
        })
    }

    /// Return the selected tokenizer strategy for diagnostics and ADR evidence.
    pub const fn tokenizer_mode(&self) -> TokenizerMode {
        self.mode
    }

    /// Explain why the ADR-0009 fallback is selected for this build.
    pub const fn fallback_reason(&self) -> &'static str {
        "rusqlite 0.43 exposes FTS5 pointers but no safe tokenizer-registration wrapper; the required callback lifetime and unsafe FFI boundary are isolated for a future lyo_cjk implementation, so this spike selects bundled SQLite trigram plus exact short-query scanning"
    }

    /// Tokenize text into CJK single characters, jieba search-mode terms, and
    /// lower-cased ASCII words. The output is deterministic and safe to store
    /// in the FTS5 external-content table.
    pub fn tokenize(&self, text: &str) -> Vec<String> {
        let mut tokens = Vec::new();
        for word in self.jieba.cut_for_search(text, false) {
            let normalized = word.word.trim();
            if normalized.is_empty() {
                continue;
            }
            if normalized.chars().all(is_cjk) {
                for character in normalized.chars() {
                    tokens.push(character.to_string());
                }
            }
            tokens.push(normalized.to_lowercase());
        }
        tokens
    }

    /// Insert or replace one document in a single SQLite transaction.
    pub fn index_document(&mut self, id: i64, title: &str, body: &str) -> Result<(), SearchError> {
        let title_tokens = self.tokenize(title).join(" ");
        let body_tokens = self.tokenize(body).join(" ");
        let transaction = self.connection.transaction()?;
        transaction.execute("DELETE FROM doc_fts WHERE rowid = ?1", [id])?;
        transaction.execute("DELETE FROM documents WHERE id = ?1", [id])?;
        transaction.execute(
            "INSERT INTO documents (id, title, body) VALUES (?1, ?2, ?3)",
            params![id, title, body],
        )?;
        transaction.execute(
            "INSERT INTO doc_fts (rowid, title, body) VALUES (?1, ?2, ?3)",
            params![id, title_tokens, body_tokens],
        )?;
        transaction.commit()?;
        Ok(())
    }

    /// Search with 100% substring recall and original-text highlighting.
    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>, SearchError> {
        if query.trim().is_empty() {
            return Err(SearchError::EmptyQuery);
        }
        if limit == 0 {
            return Err(SearchError::InvalidLimit);
        }

        let normalized = self.tokenize(query).join(" OR ");
        let mut candidate_ids = HashSet::new();
        if let Ok(mut statement) = self
            .connection
            .prepare("SELECT rowid FROM doc_fts WHERE doc_fts MATCH ?1 LIMIT ?2")
        {
            if let Ok(mut rows) = statement.query(params![normalized, limit as i64]) {
                while let Some(row) = rows.next()? {
                    let id = row.get::<_, i64>(0)?;
                    candidate_ids.insert(id);
                }
            }
        }

        let mut statement = self
            .connection
            .prepare("SELECT id, title, body FROM documents ORDER BY id")?;
        let mut rows = statement.query([])?;
        let mut hits = Vec::new();
        while let Some(row) = rows.next()? {
            let id = row.get::<_, i64>(0)?;
            let title = row.get::<_, String>(1)?;
            let body = row.get::<_, String>(2)?;
            if !candidate_ids.contains(&id)
                && !contains_case_insensitive(&title, query)
                && !contains_case_insensitive(&body, query)
            {
                continue;
            }
            if !contains_case_insensitive(&title, query) && !contains_case_insensitive(&body, query)
            {
                continue;
            }
            hits.push(SearchHit {
                id,
                title,
                snippet: highlight_original(&body, query),
            });
            if hits.len() >= limit {
                break;
            }
        }
        Ok(hits)
    }

    /// Measure a query latency in milliseconds for spike evidence.
    pub fn measure_query_ms(&self, query: &str, limit: usize) -> Result<f64, SearchError> {
        let start = Instant::now();
        let _ = self.search(query, limit)?;
        Ok(start.elapsed().as_secs_f64() * 1000.0)
    }

    /// Return the number of indexed documents.
    pub fn document_count(&self) -> Result<i64, SearchError> {
        let count = self
            .connection
            .query_row("SELECT count(*) FROM documents", [], |row| row.get(0))?;
        Ok(count)
    }

    /// Check that the external-content FTS5 table is registered by SQLite.
    pub fn fts5_available(&self) -> Result<bool, SearchError> {
        let name = self
            .connection
            .query_row(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='doc_fts'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        Ok(name.is_some())
    }
}

fn is_cjk(character: char) -> bool {
    matches!(
        character as u32,
        0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x20000..=0x2FA1F
    )
}

fn contains_case_insensitive(haystack: &str, needle: &str) -> bool {
    haystack.to_lowercase().contains(&needle.to_lowercase())
}

fn highlight_original(text: &str, query: &str) -> String {
    if let Some(start) = text.to_lowercase().find(&query.to_lowercase()) {
        let end = start.saturating_add(query.len());
        let Some(prefix) = text.get(..start) else {
            return text.to_owned();
        };
        let Some(matched) = text.get(start..end) else {
            return text.to_owned();
        };
        let Some(suffix) = text.get(end..) else {
            return text.to_owned();
        };
        return format!("{prefix}<b>{matched}</b>{suffix}");
    }
    text.to_owned()
}

impl VaultStorage {
    /// Search indexed pages while retaining exact substring recall for short
    /// CJK queries and malformed FTS expressions.
    pub fn search_pages(
        &self,
        query: &str,
        limit: usize,
        include_deleted: bool,
    ) -> CoreResult<Vec<PageSearchHit>> {
        if query.trim().is_empty() {
            return Err(CoreError::InvalidInput(
                "query must not be empty".to_owned(),
            ));
        }
        if limit == 0 {
            return Err(CoreError::InvalidInput(
                "result limit must be greater than zero".to_owned(),
            ));
        }
        let normalized = query.trim();
        let normalized_lower = normalized.to_lowercase();
        let sql_filter_safe = normalized.is_ascii() || normalized.chars().all(is_cjk);
        let mut candidates = HashSet::new();
        if normalized.chars().count() >= 3 {
            let fts_query = format!("\"{}\"", normalized.replace('"', " "));
            if let Ok(mut statement) = self
                .conn
                .prepare("SELECT doc_id FROM doc_fts WHERE doc_fts MATCH ?1")
            {
                if let Ok(mut rows) = statement.query(params![fts_query]) {
                    while let Ok(Some(row)) = rows.next() {
                        if let Ok(doc_id) = row.get::<_, String>(0) {
                            candidates.insert(doc_id);
                        }
                    }
                }
            }
        }

        let deleted_filter = if include_deleted {
            ""
        } else {
            " AND deleted_at IS NULL"
        };
        let match_clause = if sql_filter_safe {
            "(instr(title, ?1) > 0 OR instr(plain_text, ?1) > 0 OR instr(lower(title), ?2) > 0 OR instr(lower(plain_text), ?2) > 0)"
        } else {
            "(?1 IS NOT NULL OR ?2 IS NOT NULL)"
        };
        let sql = format!(
            "SELECT doc_id,title,plain_text,opened_at,deleted_at FROM page_index WHERE {match_clause}{deleted_filter}"
        );
        let mut statement = self.conn.prepare(&sql).map_err(map_search_sqlite)?;
        let rows = statement
            .query_map(params![normalized, normalized_lower], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<i64>>(3)?,
                    row.get::<_, Option<i64>>(4)?,
                ))
            })
            .map_err(map_search_sqlite)?;
        let mut hits = Vec::new();
        for row in rows {
            let (doc_id, title, body, opened_at, deleted_at) = row.map_err(map_search_sqlite)?;
            let title_match = find_case_insensitive(&title, normalized).is_some();
            let body_match = find_case_insensitive(&body, normalized).is_some();
            if !title_match && !body_match {
                continue;
            }
            let title_count = count_case_insensitive(&title, normalized);
            let body_count = count_case_insensitive(&body, normalized);
            let recency = opened_at.unwrap_or(0).max(0) as f64 / 1_000_000_000_000.0;
            let indexed_bonus = if candidates.contains(&doc_id) {
                0.001
            } else {
                0.0
            };
            let score = (title_count as f64 * 5.0) + body_count as f64 + recency + indexed_bonus;
            let snippet = if body_match {
                highlight_window(&body, normalized)
            } else {
                highlight_window(&title, normalized)
            };
            hits.push(PageSearchHit {
                doc_id,
                title,
                snippet,
                score,
                opened_at,
                deleted_at,
            });
        }
        hits.sort_by(|left, right| {
            right
                .score
                .total_cmp(&left.score)
                .then_with(|| left.title.cmp(&right.title))
                .then_with(|| left.doc_id.cmp(&right.doc_id))
        });
        hits.truncate(limit);
        Ok(hits)
    }
}

fn map_search_sqlite(error: rusqlite::Error) -> CoreError {
    CoreError::Storage(error.to_string())
}

fn count_case_insensitive(text: &str, query: &str) -> usize {
    let query_lower = query.to_lowercase();
    if query_lower.is_empty() {
        return 0;
    }
    let mut count = 0_usize;
    let mut offset = 0_usize;
    while let Some((start, end)) = find_case_insensitive_from(text, &query_lower, offset) {
        count = count.saturating_add(1);
        offset = end.max(start.saturating_add(1));
        if offset >= text.len() {
            break;
        }
    }
    count
}

fn find_case_insensitive(text: &str, query: &str) -> Option<(usize, usize)> {
    find_case_insensitive_from(text, &query.to_lowercase(), 0)
}

fn find_case_insensitive_from(
    text: &str,
    query_lower: &str,
    offset: usize,
) -> Option<(usize, usize)> {
    if query_lower.is_empty() {
        return None;
    }
    let start_offset = text
        .char_indices()
        .find_map(|(index, _)| (index >= offset).then_some(index))
        .or_else(|| (offset == 0).then_some(0))?;
    let suffix = text.get(start_offset..)?;
    if query_lower.chars().all(is_cjk) {
        let relative_start = suffix.find(query_lower)?;
        let start = start_offset.saturating_add(relative_start);
        return Some((start, start.saturating_add(query_lower.len())));
    }
    let mut lower_offset = 0_usize;
    while lower_offset <= suffix.len() {
        let candidate = suffix.get(lower_offset..)?;
        if candidate.to_lowercase().starts_with(query_lower) {
            let start = start_offset.saturating_add(lower_offset);
            let query_chars = query_lower.chars().count();
            let end = text
                .get(start..)
                .and_then(|value| value.char_indices().nth(query_chars))
                .map(|(index, _)| start.saturating_add(index))
                .unwrap_or_else(|| text.len());
            return Some((start, end));
        }
        let next = suffix
            .get(lower_offset..)
            .and_then(|value| value.chars().next())
            .map(|character| lower_offset.saturating_add(character.len_utf8()));
        let Some(next) = next else {
            break;
        };
        lower_offset = next;
    }
    None
}

fn highlight_window(text: &str, query: &str) -> String {
    let Some((start, end)) = find_case_insensitive(text, query) else {
        return text.chars().take(120).collect();
    };
    let prefix_has_more = text
        .get(..start)
        .map(|value| value.chars().count() > 60)
        .unwrap_or(false);
    let prefix = text
        .get(..start)
        .unwrap_or_default()
        .chars()
        .rev()
        .take(60)
        .collect::<String>()
        .chars()
        .rev()
        .collect::<String>();
    let suffix = text
        .get(end..)
        .unwrap_or_default()
        .chars()
        .take(60)
        .collect::<String>();
    let matched = text.get(start..end).unwrap_or_default();
    let prefix_ellipsis = if prefix_has_more { "…" } else { "" };
    let suffix_has_more = text
        .get(end..)
        .map(|value| value.chars().count() > 60)
        .unwrap_or(false);
    let suffix_ellipsis = if suffix_has_more { "…" } else { "" };
    format!("{prefix_ellipsis}{prefix}<b>{matched}</b>{suffix}{suffix_ellipsis}")
}

#[cfg(test)]
mod tests {
    use super::{CjkSearchIndex, TokenizerMode};

    #[test]
    fn fallback_index_preserves_original_snippet() {
        let setup = CjkSearchIndex::in_memory();
        assert!(setup.is_ok());
        let Ok(mut index) = setup else {
            return;
        };
        let indexed = index.index_document(1, "标题", "这是一个中文搜索文档");
        assert!(indexed.is_ok());
        assert_eq!(index.tokenizer_mode(), TokenizerMode::TrigramFallback);
        assert!(index
            .fallback_reason()
            .contains("no safe tokenizer-registration"));
        assert_eq!(index.fts5_available().ok(), Some(true));
        let hits = index.search("中文", 10);
        assert_eq!(hits.as_ref().ok().map(Vec::len), Some(1));
        assert_eq!(
            hits.as_ref()
                .ok()
                .and_then(|items| items.first())
                .map(|hit| hit.snippet.as_str()),
            Some("这是一个<b>中文</b>搜索文档")
        );
        assert_eq!(
            hits.as_ref()
                .ok()
                .and_then(|items| items.first())
                .map(|hit| hit.snippet.contains("中 文")),
            Some(false)
        );
    }
}
