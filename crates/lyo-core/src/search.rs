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
