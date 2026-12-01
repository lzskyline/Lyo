//! Deterministic SQLite projections derived from Loro snapshots and updates.

use crate::storage::{extract_links, extract_primary_text, sha256_hex, VaultStorage};
use crate::{CoreError, Result};
use loro::{ExportMode, LoroDoc};
use rusqlite::params;
use std::collections::HashMap;

impl VaultStorage {
    pub fn rebuild_projections(&mut self) -> Result<()> {
        let mut pages = self.list_tree()?;
        pages.extend(self.list_trash()?);
        let mut unique = HashMap::new();
        for page in pages {
            unique.insert(page.doc_id.clone(), page);
        }

        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        tx.execute("DELETE FROM page_index", [])
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        tx.execute("DELETE FROM links", [])
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        tx.execute("DELETE FROM chunks", [])
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        tx.execute("DELETE FROM doc_fts", [])
            .map_err(|error| CoreError::Storage(error.to_string()))?;

        for page in unique.values() {
            let snapshot: Vec<u8> = tx
                .query_row(
                    "SELECT snapshot FROM docs WHERE doc_id=?1",
                    params![page.doc_id],
                    |row| row.get(0),
                )
                .map_err(|error| CoreError::Storage(error.to_string()))?;
            let doc = LoroDoc::from_snapshot(&snapshot)
                .map_err(|error| CoreError::Loro(error.to_string()))?;
            let mut updates = tx
                .prepare("SELECT bytes FROM doc_updates WHERE doc_id=?1 ORDER BY id")
                .map_err(|error| CoreError::Storage(error.to_string()))?;
            let rows = updates
                .query_map(params![page.doc_id], |row| row.get::<_, Vec<u8>>(0))
                .map_err(|error| CoreError::Storage(error.to_string()))?;
            for row in rows {
                let bytes = row.map_err(|error| CoreError::Storage(error.to_string()))?;
                doc.import(&bytes)
                    .map_err(|error| CoreError::Loro(error.to_string()))?;
            }
            let plain_text = extract_primary_text(&doc);
            let content_hash = sha256_hex(plain_text.as_bytes());
            tx.execute(
                "INSERT INTO page_index(doc_id,parent_id,title,icon,pinned,deleted_at,edited_after_delete,plain_text,content_hash,opened_at,updated_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                params![
                    page.doc_id,
                    page.parent_id,
                    page.title,
                    page.icon,
                    if page.pinned { 1_i64 } else { 0_i64 },
                    page.deleted_at,
                    if page.edited_after_delete { 1_i64 } else { 0_i64 },
                    plain_text,
                    content_hash,
                    page.opened_at,
                    page.updated_at
                ],
            )
            .map_err(|error| CoreError::Storage(error.to_string()))?;
            tx.execute("DELETE FROM doc_fts WHERE doc_id=?1", params![page.doc_id])
                .map_err(|error| CoreError::Storage(error.to_string()))?;
            tx.execute(
                "INSERT INTO doc_fts(doc_id,title,plain_text,content_hash) VALUES(?1,?2,?3,?4)",
                params![page.doc_id, page.title, plain_text, content_hash],
            )
            .map_err(|error| CoreError::Storage(error.to_string()))?;
            for (destination, anchor) in extract_links(&plain_text) {
                tx.execute(
                    "INSERT OR IGNORE INTO links(src,dst,anchor) VALUES(?1,?2,?3)",
                    params![page.doc_id, destination, anchor],
                )
                .map_err(|error| CoreError::Storage(error.to_string()))?;
            }
        }
        tx.commit()
            .map_err(|error| CoreError::Storage(error.to_string()))
    }

    pub fn projected_content_hash(&self, doc_id: &str) -> Result<String> {
        self.conn
            .query_row(
                "SELECT content_hash FROM page_index WHERE doc_id=?1",
                params![doc_id],
                |row| row.get(0),
            )
            .map_err(|error| match error {
                rusqlite::Error::QueryReturnedNoRows => CoreError::NotFound,
                other => CoreError::Storage(other.to_string()),
            })
    }

    pub fn export_document_snapshot(&self, doc_id: &str) -> Result<Vec<u8>> {
        self.load_loro(doc_id).and_then(|doc| {
            doc.export(ExportMode::Snapshot)
                .map_err(|error| CoreError::Loro(error.to_string()))
        })
    }
}
