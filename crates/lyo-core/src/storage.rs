//! SQLite WAL storage and the workspace LoroTree.

use crate::crdt::{DocumentState, PageEntry, RevisionRecord};
use crate::{CoreError, DiffBlock, DiffKind, Result, VaultStatus};
use loro::{ExportMode, LoroDoc, LoroValue, ToJson, TreeID, TreeParentId, VersionVector};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, Connection, OptionalExtension, Row};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use ulid::Ulid;

pub(crate) const CURRENT_DB_SCHEMA_VERSION: i64 = 3;
const WORKSPACE_DOC_ID: &str = "workspace";
const DEFAULT_PAGE_TITLE: &str = "Untitled";

/// A local-first SQLite vault. The connection is intentionally private so all writes
/// flow through the transaction helpers in this module.
pub struct VaultStorage {
    pub(crate) conn: Connection,
    pub(crate) path: Option<PathBuf>,
}

impl std::fmt::Debug for VaultStorage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VaultStorage")
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

impl VaultStorage {
    pub fn vault_status(&self) -> Result<VaultStatus> {
        let (pending_outbox, last_sync_at) = self
            .conn
            .query_row(
                "SELECT COUNT(*) FILTER (WHERE acked_at IS NULL), MAX(acked_at) FROM outbox",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(map_sqlite)?;
        let (page_count, trash_count) = self
            .conn
            .query_row(
                "SELECT COUNT(*), COUNT(deleted_at) FROM page_index",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(map_sqlite)?;
        let meta = |key: &str| -> Result<Option<String>> {
            self.conn
                .query_row(
                    "SELECT CAST(value AS TEXT) FROM meta WHERE key=?1",
                    params![key],
                    |row| row.get(0),
                )
                .optional()
                .map_err(map_sqlite)
        };
        let timestamp = |key: &str| -> Result<Option<i64>> {
            meta(key)?
                .map(|value| {
                    value
                        .parse()
                        .map_err(|_| CoreError::Integrity(String::from("invalid vault timestamp")))
                })
                .transpose()
        };
        Ok(VaultStatus {
            sync_state: String::from(if pending_outbox == 0 {
                "synced"
            } else {
                "pending"
            }),
            pending_outbox,
            last_sync_at,
            last_snapshot_at: timestamp("last_snapshot_at")?,
            last_backup_at: timestamp("last_backup_at")?,
            vps_healthy: false,
            koofr_healthy: timestamp("last_backup_at")?.is_some(),
            device_id: meta("device_id")?.ok_or(CoreError::NotFound)?,
            page_count,
            trash_count,
        })
    }

    pub fn document_plain_text(&self, doc_id: &str) -> Result<String> {
        self.conn
            .query_row(
                "SELECT plain_text FROM page_index WHERE doc_id=?1",
                params![doc_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(map_sqlite)?
            .ok_or(CoreError::NotFound)
    }

    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path).map_err(map_sqlite)?;
        let mut storage = Self {
            conn,
            path: Some(path.to_path_buf()),
        };
        storage.configure_connection()?;
        storage.migrate()?;
        storage.quick_check()?;
        Ok(storage)
    }

    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory().map_err(map_sqlite)?;
        let mut storage = Self { conn, path: None };
        storage.configure_connection()?;
        storage.migrate()?;
        storage.quick_check()?;
        Ok(storage)
    }

    fn configure_connection(&mut self) -> Result<()> {
        self.conn
            .execute_batch(
                "PRAGMA journal_mode=WAL;
                 PRAGMA synchronous=FULL;
                 PRAGMA foreign_keys=ON;
                 PRAGMA busy_timeout=5000;",
            )
            .map_err(map_sqlite)
    }

    fn quick_check(&self) -> Result<()> {
        let result: String = self
            .conn
            .query_row("PRAGMA quick_check", [], |row| row.get(0))
            .map_err(map_sqlite)?;
        if result.eq_ignore_ascii_case("ok") {
            Ok(())
        } else {
            Err(CoreError::Integrity("SQLite quick_check failed".to_owned()))
        }
    }

    fn migrate(&mut self) -> Result<()> {
        self.conn
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value BLOB NOT NULL)",
            )
            .map_err(map_sqlite)?;
        let current = self
            .conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'db_schema_version'",
                [],
                |row| row.get::<_, SqlValue>(0),
            )
            .optional()
            .map_err(map_sqlite)?
            .and_then(|value| match value {
                SqlValue::Blob(bytes) => String::from_utf8(bytes).ok(),
                SqlValue::Text(text) => Some(text),
                _ => None,
            })
            .and_then(|value| value.parse::<i64>().ok())
            .unwrap_or(0);

        if current > 0 && current < CURRENT_DB_SCHEMA_VERSION {
            self.create_pre_migration_snapshot()?;
        }

        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        create_schema(&tx)?;
        ensure_column(&tx, "docs", "kind", "TEXT NOT NULL DEFAULT 'page'")?;
        ensure_column(&tx, "docs", "snapshot_vv", "BLOB NOT NULL DEFAULT X''")?;
        ensure_column(&tx, "docs", "schema_version", "INTEGER NOT NULL DEFAULT 1")?;
        ensure_column(&tx, "docs", "updated_at", "INTEGER NOT NULL DEFAULT 0")?;
        ensure_column(
            &tx,
            "doc_updates",
            "origin",
            "TEXT NOT NULL DEFAULT 'local'",
        )?;
        ensure_column(
            &tx,
            "doc_updates",
            "created_at",
            "INTEGER NOT NULL DEFAULT 0",
        )?;
        ensure_column(
            &tx,
            "page_index",
            "edited_after_delete",
            "INTEGER NOT NULL DEFAULT 0",
        )?;
        ensure_column(&tx, "page_index", "plain_text", "TEXT NOT NULL DEFAULT ''")?;
        ensure_column(
            &tx,
            "page_index",
            "content_hash",
            "TEXT NOT NULL DEFAULT ''",
        )?;
        ensure_column(&tx, "page_index", "opened_at", "INTEGER")?;
        ensure_trigram_fts(&tx)?;
        tx.execute(
            "INSERT INTO meta(key, value) VALUES('db_schema_version', ?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![CURRENT_DB_SCHEMA_VERSION.to_string().into_bytes()],
        )
        .map_err(map_sqlite)?;
        tx.execute(
            "INSERT OR IGNORE INTO meta(key,value) VALUES('device_id',?1)",
            params![Ulid::new().to_string()],
        )
        .map_err(map_sqlite)?;
        tx.commit().map_err(map_sqlite)?;

        self.ensure_workspace()
    }

    fn create_pre_migration_snapshot(&self) -> Result<()> {
        let Some(path) = self.path.as_ref() else {
            return Ok(());
        };
        let parent = path.parent().unwrap_or_else(|| Path::new("."));
        let name = path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("lyo.db");
        let snapshot = parent.join(format!("{name}.pre_migration-{}.sqlite", now_ms()));
        let _ = std::fs::remove_file(&snapshot);
        let escaped = sql_path(&snapshot)?;
        self.conn
            .execute_batch(&format!("VACUUM INTO '{escaped}'"))
            .map_err(map_sqlite)
    }

    fn ensure_workspace(&self) -> Result<()> {
        let present = self
            .conn
            .query_row(
                "SELECT 1 FROM docs WHERE doc_id = ?1",
                params![WORKSPACE_DOC_ID],
                |_row| Ok(true),
            )
            .optional()
            .map_err(map_sqlite)?
            .unwrap_or(false);
        if present {
            return Ok(());
        }
        let doc = LoroDoc::new();
        let snapshot = doc.export(ExportMode::Snapshot).map_err(map_loro)?;
        let vv = serde_json::to_vec(&doc.oplog_vv()).map_err(map_json)?;
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        tx.execute(
            "INSERT INTO docs(doc_id, kind, snapshot, snapshot_vv, schema_version, updated_at)
             VALUES(?1, 'workspace', ?2, ?3, ?4, ?5)",
            params![
                WORKSPACE_DOC_ID,
                snapshot,
                vv,
                crate::schema_gen::SCHEMA_VERSION,
                now_ms()
            ],
        )
        .map_err(map_sqlite)?;
        tx.commit().map_err(map_sqlite)
    }

    pub fn load_document_state(&self, doc_id: &str) -> Result<DocumentState> {
        let row = self
            .conn
            .query_row(
                "SELECT snapshot, snapshot_vv, schema_version FROM docs WHERE doc_id=?1",
                params![doc_id],
                |row| {
                    Ok((
                        row.get::<_, Vec<u8>>(0)?,
                        row.get::<_, Vec<u8>>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .optional()
            .map_err(map_sqlite)?
            .ok_or(CoreError::NotFound)?;
        let schema_version = u32::try_from(row.2)
            .map_err(|_| CoreError::Integrity("invalid schema version".to_owned()))?;
        Ok(DocumentState {
            snapshot: row.0,
            version_vector: row.1,
            schema_version,
            read_only: schema_version > crate::schema_gen::SCHEMA_VERSION,
        })
    }

    pub fn create_page(&self, parent_id: Option<&str>, title: &str) -> Result<String> {
        let doc_id = Ulid::new().to_string();
        self.create_page_with_id(parent_id, title, &doc_id)
    }

    /// Creates a page with a caller-provided stable document identifier.
    /// This is used by import and server mirror paths that already have a doc id.
    pub fn create_page_with_id(
        &self,
        parent_id: Option<&str>,
        title: &str,
        requested_doc_id: &str,
    ) -> Result<String> {
        validate_text(title)?;
        validate_id(requested_doc_id)?;
        let doc_id = requested_doc_id.to_owned();
        let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
        let before_vv = workspace.oplog_vv();
        let tree = workspace.get_tree("pages");
        tree.enable_fractional_index(0);
        let parent = self.find_node(&tree, parent_id)?;
        let node = tree.create(parent).map_err(map_loro)?;
        let meta = tree.get_meta(node).map_err(map_loro)?;
        insert_meta(&meta, "doc_id", doc_id.clone())?;
        insert_meta(&meta, "title", title.to_owned())?;
        insert_meta(&meta, "icon", String::new())?;
        insert_meta(&meta, "pinned", false)?;
        insert_meta(&meta, "deleted_at", 0_i64)?;
        insert_meta(&meta, "edited_after_delete", false)?;
        workspace.commit();

        let page_doc = LoroDoc::new();
        let page_snapshot = page_doc.export(ExportMode::Snapshot).map_err(map_loro)?;
        let page_vv = serde_json::to_vec(&page_doc.oplog_vv()).map_err(map_json)?;
        let workspace_snapshot = workspace.export(ExportMode::Snapshot).map_err(map_loro)?;
        let workspace_updates = workspace
            .export(ExportMode::updates(&before_vv))
            .map_err(map_loro)?;
        let workspace_batch_id = Ulid::new().to_string();
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        tx.execute(
            "INSERT INTO docs(doc_id, kind, snapshot, snapshot_vv, schema_version, updated_at)
             VALUES(?1, 'page', ?2, ?3, ?4, ?5)",
            params![
                doc_id,
                page_snapshot,
                page_vv,
                crate::schema_gen::SCHEMA_VERSION,
                now_ms()
            ],
        )
        .map_err(map_sqlite)?;
        tx.execute(
            "INSERT INTO doc_updates(doc_id,batch_id,bytes,origin,created_at) VALUES(?1,?2,?3,'local',?4)",
            params![WORKSPACE_DOC_ID, workspace_batch_id, workspace_updates, now_ms()],
        )
        .map_err(map_sqlite)?;
        tx.execute(
            "INSERT OR IGNORE INTO outbox(batch_id,channel) VALUES(?1,'vps'),(?1,'koofr')",
            params![workspace_batch_id],
        )
        .map_err(map_sqlite)?;
        tx.execute(
            "UPDATE docs SET snapshot=?1, snapshot_vv=?2, updated_at=?3 WHERE doc_id=?4",
            params![
                workspace_snapshot,
                serde_json::to_vec(&workspace.oplog_vv()).map_err(map_json)?,
                now_ms(),
                WORKSPACE_DOC_ID
            ],
        )
        .map_err(map_sqlite)?;
        insert_page_index_tx(&tx, &workspace, node, now_ms())?;
        tx.commit().map_err(map_sqlite)?;
        Ok(doc_id)
    }

    /// Ensures that a page document exists without changing the workspace tree.
    /// Sync mirror reconstruction uses this after applying the authoritative
    /// workspace updates so page metadata remains solely owned by that tree.
    pub fn ensure_page_document(&self, requested_doc_id: &str) -> Result<()> {
        validate_id(requested_doc_id)?;
        if requested_doc_id == WORKSPACE_DOC_ID {
            return Err(CoreError::InvalidInput(String::from(
                "workspace is not a page document",
            )));
        }
        let exists = self
            .conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM docs WHERE doc_id=?1)",
                params![requested_doc_id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(map_sqlite)?;
        if exists {
            return Ok(());
        }
        let page_doc = LoroDoc::new();
        let snapshot = page_doc.export(ExportMode::Snapshot).map_err(map_loro)?;
        let version_vector = serde_json::to_vec(&page_doc.oplog_vv()).map_err(map_json)?;
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        tx.execute(
            "INSERT INTO docs(doc_id,kind,snapshot,snapshot_vv,schema_version,updated_at)
             VALUES(?1,'page',?2,?3,?4,?5)",
            params![
                requested_doc_id,
                snapshot,
                version_vector,
                crate::schema_gen::SCHEMA_VERSION,
                now_ms()
            ],
        )
        .map_err(map_sqlite)?;
        tx.commit().map_err(map_sqlite)
    }

    pub fn rename_page(&self, doc_id: &str, title: &str) -> Result<()> {
        validate_text(title)?;
        self.update_workspace_meta(doc_id, |meta| insert_meta(meta, "title", title.to_owned()))
    }

    pub fn set_page_icon(&self, doc_id: &str, icon: Option<&str>) -> Result<()> {
        if let Some(value) = icon {
            validate_text(value)?;
        }
        self.update_workspace_meta(doc_id, |meta| {
            insert_meta(meta, "icon", icon.unwrap_or_default().to_owned())
        })
    }

    pub fn toggle_pin(&self, doc_id: &str) -> Result<bool> {
        let mut result = false;
        self.update_workspace_meta(doc_id, |meta| {
            let current = map_bool(meta, "pinned").unwrap_or(false);
            result = !current;
            insert_meta(meta, "pinned", result)
        })?;
        Ok(result)
    }

    pub fn record_page_opened(&self, doc_id: &str, opened_at: i64) -> Result<()> {
        if opened_at < 0 {
            return Err(CoreError::InvalidInput("invalid timestamp".to_owned()));
        }
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        tx.execute(
            "UPDATE page_index SET opened_at=?1 WHERE doc_id=?2",
            params![opened_at, doc_id],
        )
        .map_err(map_sqlite)?;
        if tx.changes() == 0 {
            return Err(CoreError::NotFound);
        }
        tx.commit().map_err(map_sqlite)
    }

    pub fn move_page(&self, doc_id: &str, parent_id: Option<&str>, index: usize) -> Result<()> {
        let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
        let before_vv = workspace.oplog_vv();
        let tree = workspace.get_tree("pages");
        tree.enable_fractional_index(0);
        let target = self
            .find_node_by_doc_id(&tree, doc_id)?
            .ok_or(CoreError::NotFound)?;
        let parent = self.find_node(&tree, parent_id)?;
        if let Some(parent_node) = parent {
            if parent_node == target || is_descendant(&tree, parent_node, target) {
                return Err(CoreError::InvalidInput(
                    "page move would create a cycle".to_owned(),
                ));
            }
        }
        tree.mov_to(target, parent, index).map_err(map_loro)?;
        workspace.commit();
        self.persist_workspace_since(&workspace, &before_vv, "local")
    }

    pub fn soft_delete_page(&self, doc_id: &str, deleted_at: i64) -> Result<()> {
        if deleted_at < 0 {
            return Err(CoreError::InvalidInput("invalid timestamp".to_owned()));
        }
        self.update_workspace_meta(doc_id, |meta| {
            insert_meta(meta, "deleted_at", deleted_at)?;
            insert_meta(meta, "edited_after_delete", false)
        })
    }

    pub fn restore_page(&self, doc_id: &str) -> Result<()> {
        self.update_workspace_meta(doc_id, |meta| {
            insert_meta(meta, "deleted_at", 0_i64)?;
            insert_meta(meta, "edited_after_delete", false)
        })
    }

    pub fn purge_expired_trash(&self, now_ms: i64, retention_days: i64) -> Result<Vec<String>> {
        if now_ms < 0 || retention_days < 0 {
            return Err(CoreError::InvalidInput(
                "invalid retention arguments".to_owned(),
            ));
        }
        let cutoff = now_ms.saturating_sub(retention_days.saturating_mul(86_400_000));
        let rows = self.list_trash()?;
        let expired = rows
            .into_iter()
            .filter(|page| page.deleted_at.is_some_and(|value| value <= cutoff))
            .map(|page| page.doc_id)
            .collect::<Vec<_>>();
        if expired.is_empty() {
            return Ok(expired);
        }
        let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
        let before_vv = workspace.oplog_vv();
        let tree = workspace.get_tree("pages");
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        for doc_id in &expired {
            if let Some(node) = self.find_node_by_doc_id(&tree, doc_id)? {
                tree.delete(node).map_err(map_loro)?;
            }
            tx.execute("DELETE FROM page_index WHERE doc_id=?1", params![doc_id])
                .map_err(map_sqlite)?;
            tx.execute("DELETE FROM doc_updates WHERE doc_id=?1", params![doc_id])
                .map_err(map_sqlite)?;
            tx.execute("DELETE FROM links WHERE src=?1 OR dst=?1", params![doc_id])
                .map_err(map_sqlite)?;
            tx.execute("DELETE FROM revisions WHERE doc_id=?1", params![doc_id])
                .map_err(map_sqlite)?;
            tx.execute("DELETE FROM chunks WHERE doc_id=?1", params![doc_id])
                .map_err(map_sqlite)?;
            tx.execute("DELETE FROM doc_fts WHERE doc_id=?1", params![doc_id])
                .map_err(map_sqlite)?;
            tx.execute("DELETE FROM docs WHERE doc_id=?1", params![doc_id])
                .map_err(map_sqlite)?;
        }
        workspace.commit();
        let snapshot = workspace.export(ExportMode::Snapshot).map_err(map_loro)?;
        let updates = workspace
            .export(ExportMode::updates(&before_vv))
            .map_err(map_loro)?;
        let batch_id = Ulid::new().to_string();
        tx.execute(
            "UPDATE docs SET snapshot=?1, snapshot_vv=?2, updated_at=?3 WHERE doc_id=?4",
            params![
                snapshot,
                serde_json::to_vec(&workspace.oplog_vv()).map_err(map_json)?,
                now_ms,
                WORKSPACE_DOC_ID
            ],
        )
        .map_err(map_sqlite)?;
        tx.execute(
            "INSERT INTO doc_updates(doc_id,batch_id,bytes,origin,created_at) VALUES(?1,?2,?3,'local',?4)",
            params![WORKSPACE_DOC_ID, batch_id, updates, now_ms],
        )
        .map_err(map_sqlite)?;
        tx.execute(
            "INSERT OR IGNORE INTO outbox(batch_id,channel) VALUES(?1,'vps'),(?1,'koofr')",
            params![batch_id],
        )
        .map_err(map_sqlite)?;
        tx.commit().map_err(map_sqlite)?;
        Ok(expired)
    }

    pub fn list_tree(&self) -> Result<Vec<PageEntry>> {
        let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
        let tree = workspace.get_tree("pages");
        let mut entries = Vec::new();
        for node in tree.get_nodes(false) {
            if let Some(entry) = self.page_entry(&tree, node.id, Some(node.parent))? {
                if entry.deleted_at.is_none() {
                    entries.push(entry);
                }
            }
        }
        Ok(entries)
    }

    pub fn list_trash(&self) -> Result<Vec<PageEntry>> {
        let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
        let tree = workspace.get_tree("pages");
        let mut entries = Vec::new();
        for node in tree.get_nodes(true) {
            if let Some(entry) = self.page_entry(&tree, node.id, Some(node.parent))? {
                if entry.deleted_at.is_some() {
                    entries.push(entry);
                }
            }
        }
        entries.sort_by_key(|entry| entry.deleted_at.unwrap_or(i64::MAX));
        Ok(entries)
    }

    pub fn list_recent(&self, limit: usize) -> Result<Vec<PageEntry>> {
        let mut entries = self.list_tree()?;
        entries.retain(|entry| entry.opened_at.is_some());
        entries.sort_by_key(|entry| std::cmp::Reverse(entry.opened_at));
        entries.truncate(limit);
        Ok(entries)
    }

    pub fn diff_revision(&self, doc_id: &str, rev_id: &str) -> Result<Vec<DiffBlock>> {
        let snapshot = self
            .conn
            .query_row(
                "SELECT snapshot FROM revisions WHERE rev_id=?1 AND doc_id=?2",
                params![rev_id, doc_id],
                |row| row.get::<_, Option<Vec<u8>>>(0),
            )
            .optional()
            .map_err(map_sqlite)?
            .ok_or(CoreError::NotFound)?
            .ok_or_else(|| CoreError::Integrity(String::from("revision has no snapshot")))?;
        let previous = LoroDoc::from_snapshot(&snapshot).map_err(map_loro)?;
        let current = self.load_loro(doc_id)?;
        let old = crate::projection::document_blocks(&previous);
        let new = crate::projection::document_blocks(&current);
        Ok(diff_blocks(&old, &new))
    }

    pub fn apply_document_update(
        &self,
        doc_id: &str,
        batch_id: &str,
        update_bytes: &[u8],
        origin: &str,
    ) -> Result<()> {
        validate_id(doc_id)?;
        validate_id(batch_id)?;
        if !matches!(origin, "local" | "vps" | "koofr" | "import" | "restore") {
            return Err(CoreError::InvalidInput("invalid update origin".to_owned()));
        }
        let exists = self
            .conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM doc_updates WHERE doc_id=?1 AND batch_id=?2)",
                params![doc_id, batch_id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(map_sqlite)?;
        if exists {
            return Ok(());
        }
        let schema_version = self
            .conn
            .query_row(
                "SELECT schema_version FROM docs WHERE doc_id=?1",
                params![doc_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(map_sqlite)?
            .ok_or(CoreError::NotFound)?;
        if schema_version > i64::from(crate::schema_gen::SCHEMA_VERSION) {
            return Err(CoreError::InvalidInput(
                "document schema is newer than this client".to_owned(),
            ));
        }
        let current = self.load_loro(doc_id)?;
        current
            .import_with(update_bytes, origin)
            .map_err(map_loro)?;
        let snapshot = current.export(ExportMode::Snapshot).map_err(map_loro)?;
        let vv = serde_json::to_vec(&current.oplog_vv()).map_err(map_json)?;
        let timestamp = now_ms();
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        tx.execute(
            "UPDATE docs SET snapshot=?1, snapshot_vv=?2, updated_at=?3 WHERE doc_id=?4",
            params![snapshot, vv, timestamp, doc_id],
        )
        .map_err(map_sqlite)?;
        if tx.changes() == 0 {
            return Err(CoreError::NotFound);
        }
        tx.execute(
            "INSERT INTO doc_updates(doc_id,batch_id,bytes,origin,created_at) VALUES(?1,?2,?3,?4,?5)",
            params![doc_id, batch_id, update_bytes, origin, timestamp],
        )
        .map_err(map_sqlite)?;
        tx.execute(
            "INSERT OR IGNORE INTO outbox(batch_id,channel) VALUES(?1,'vps'),(?1,'koofr')",
            params![batch_id],
        )
        .map_err(map_sqlite)?;
        if doc_id != WORKSPACE_DOC_ID {
            self.refresh_page_index_tx(&tx, doc_id, timestamp)?;
            let deleted = tx
                .query_row(
                    "SELECT deleted_at FROM page_index WHERE doc_id=?1",
                    params![doc_id],
                    |row| row.get::<_, Option<i64>>(0),
                )
                .optional()
                .map_err(map_sqlite)?
                .flatten()
                .is_some();
            if deleted {
                tx.execute(
                    "UPDATE page_index SET edited_after_delete=1 WHERE doc_id=?1",
                    params![doc_id],
                )
                .map_err(map_sqlite)?;
                self.set_workspace_edited_after_delete_tx(&tx, doc_id)?;
            }
        }
        tx.commit().map_err(map_sqlite)
    }

    pub fn merge_workspace_update(&self, update_bytes: &[u8]) -> Result<()> {
        let batch_id = Ulid::new().to_string();
        self.apply_document_update(WORKSPACE_DOC_ID, &batch_id, update_bytes, "vps")?;
        self.repair_workspace_projection()
    }

    pub fn create_revision(&self, doc_id: &str, reason: &str) -> Result<String> {
        validate_id(doc_id)?;
        validate_text(reason)?;
        let doc = self.load_loro(doc_id)?;
        let snapshot = doc.export(ExportMode::Snapshot).map_err(map_loro)?;
        let frontiers = serde_json::to_vec(&doc.state_frontiers().iter().collect::<Vec<_>>())
            .map_err(map_json)?;
        let title = self
            .conn
            .query_row(
                "SELECT title FROM page_index WHERE doc_id=?1",
                params![doc_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(map_sqlite)?
            .unwrap_or_else(|| doc_id.to_owned());
        let rev_id = Ulid::new().to_string();
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        tx.execute(
            "INSERT INTO revisions(rev_id,doc_id,reason,frontiers,snapshot,title,created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![rev_id, doc_id, reason, frontiers, snapshot, title, now_ms()],
        )
        .map_err(map_sqlite)?;
        tx.commit().map_err(map_sqlite)?;
        Ok(rev_id)
    }

    pub fn list_revisions(&self, doc_id: &str) -> Result<Vec<RevisionRecord>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT rev_id,doc_id,reason,frontiers,snapshot,title,created_at
                 FROM revisions WHERE doc_id=?1 ORDER BY created_at DESC, rev_id DESC",
            )
            .map_err(map_sqlite)?;
        let rows = stmt
            .query_map(params![doc_id], revision_from_row)
            .map_err(map_sqlite)?;
        let mut revisions = Vec::new();
        for row in rows {
            revisions.push(row.map_err(map_sqlite)?);
        }
        Ok(revisions)
    }

    pub fn prune_revisions(&self, doc_id: &str, now_ms: i64) -> Result<usize> {
        let revisions = self.list_revisions(doc_id)?;
        let mut hourly = HashSet::new();
        let mut daily = HashSet::new();
        let mut remove = Vec::new();
        for revision in revisions {
            if revision.reason == "manual" || revision.reason.starts_with("pre_") {
                continue;
            }
            let age = now_ms.saturating_sub(revision.created_at);
            if age <= 48 * 3_600_000 {
                let bucket = revision.created_at / 3_600_000;
                if !hourly.insert(bucket) {
                    remove.push(revision.rev_id);
                }
            } else if age <= 90 * 86_400_000 {
                let bucket = revision.created_at / 86_400_000;
                if !daily.insert(bucket) {
                    remove.push(revision.rev_id);
                }
            } else {
                remove.push(revision.rev_id);
            }
        }
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        for rev_id in &remove {
            tx.execute("DELETE FROM revisions WHERE rev_id=?1", params![rev_id])
                .map_err(map_sqlite)?;
        }
        tx.commit().map_err(map_sqlite)?;
        Ok(remove.len())
    }

    pub fn restore_revision(&self, doc_id: &str, rev_id: &str) -> Result<String> {
        if self.load_document_state(doc_id)?.read_only {
            return Err(CoreError::InvalidInput(String::from(
                "document schema is newer than this client",
            )));
        }
        let revision = self
            .conn
            .query_row(
                "SELECT rev_id,doc_id,reason,frontiers,snapshot,title,created_at FROM revisions WHERE rev_id=?1 AND doc_id=?2",
                params![rev_id, doc_id],
                revision_from_row,
            )
            .optional()
            .map_err(map_sqlite)?
            .ok_or(CoreError::NotFound)?;
        let target = revision
            .snapshot
            .ok_or(CoreError::Integrity("revision has no snapshot".to_owned()))?;
        let target_doc = LoroDoc::from_snapshot(&target).map_err(map_loro)?;
        let current = self.load_loro(doc_id)?;
        let before_vv = current.oplog_vv();
        current
            .revert_to(&target_doc.state_frontiers())
            .map_err(map_loro)?;
        self.create_revision(doc_id, "pre_restore")?;
        current.commit();
        let update = current
            .export(ExportMode::updates(&before_vv))
            .map_err(map_loro)?;
        let batch_id = Ulid::new().to_string();
        self.apply_document_update(doc_id, &batch_id, &update, "restore")?;
        Ok(batch_id)
    }

    pub(crate) fn load_loro(&self, doc_id: &str) -> Result<LoroDoc> {
        let snapshot: Vec<u8> = self
            .conn
            .query_row(
                "SELECT snapshot FROM docs WHERE doc_id=?1",
                params![doc_id],
                |row| row.get(0),
            )
            .map_err(map_sqlite)?;
        LoroDoc::from_snapshot(&snapshot).map_err(map_loro)
    }

    fn persist_workspace_since(
        &self,
        workspace: &LoroDoc,
        before_vv: &VersionVector,
        origin: &str,
    ) -> Result<()> {
        let snapshot = workspace.export(ExportMode::Snapshot).map_err(map_loro)?;
        let vv = serde_json::to_vec(&workspace.oplog_vv()).map_err(map_json)?;
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        tx.execute(
            "UPDATE docs SET snapshot=?1,snapshot_vv=?2,updated_at=?3 WHERE doc_id=?4",
            params![snapshot, vv, now_ms(), WORKSPACE_DOC_ID],
        )
        .map_err(map_sqlite)?;
        let updates = workspace
            .export(ExportMode::updates(before_vv))
            .map_err(map_loro)?;
        let batch_id = Ulid::new().to_string();
        tx.execute(
            "INSERT INTO doc_updates(doc_id,batch_id,bytes,origin,created_at) VALUES(?1,?2,?3,?4,?5)",
            params![WORKSPACE_DOC_ID, batch_id, updates, origin, now_ms()],
        )
        .map_err(map_sqlite)?;
        tx.execute(
            "INSERT OR IGNORE INTO outbox(batch_id,channel) VALUES(?1,'vps'),(?1,'koofr')",
            params![batch_id],
        )
        .map_err(map_sqlite)?;
        self.rebuild_page_indexes_tx(&tx, workspace)?;
        tx.commit().map_err(map_sqlite)
    }

    fn update_workspace_meta<F>(&self, doc_id: &str, update: F) -> Result<()>
    where
        F: FnOnce(&loro::LoroMap) -> Result<()>,
    {
        let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
        let before_vv = workspace.oplog_vv();
        let tree = workspace.get_tree("pages");
        let node = self
            .find_node_by_doc_id(&tree, doc_id)?
            .ok_or(CoreError::NotFound)?;
        let meta = tree.get_meta(node).map_err(map_loro)?;
        update(&meta)?;
        workspace.commit();
        self.persist_workspace_since(&workspace, &before_vv, "local")
    }

    fn find_node(&self, tree: &loro::LoroTree, parent_id: Option<&str>) -> Result<Option<TreeID>> {
        parent_id.map_or(Ok(None), |id| {
            self.find_node_by_doc_id(tree, id)?
                .ok_or(CoreError::NotFound)
                .map(Some)
        })
    }

    fn find_node_by_doc_id(&self, tree: &loro::LoroTree, doc_id: &str) -> Result<Option<TreeID>> {
        for node in tree.nodes() {
            if tree.is_node_deleted(&node).map_err(map_loro)? {
                continue;
            }
            let meta = tree.get_meta(node).map_err(map_loro)?;
            if map_string(&meta, "doc_id").as_deref() == Some(doc_id) {
                return Ok(Some(node));
            }
        }
        Ok(None)
    }

    fn page_entry(
        &self,
        tree: &loro::LoroTree,
        node: TreeID,
        parent: Option<TreeParentId>,
    ) -> Result<Option<PageEntry>> {
        if tree.is_node_deleted(&node).map_err(map_loro)? {
            return Ok(None);
        }
        let meta = tree.get_meta(node).map_err(map_loro)?;
        let Some(doc_id) = map_string(&meta, "doc_id") else {
            return Ok(None);
        };
        let row = self
            .conn
            .query_row(
                "SELECT opened_at,updated_at FROM page_index WHERE doc_id=?1",
                params![doc_id],
                |row| Ok((row.get::<_, Option<i64>>(0)?, row.get::<_, i64>(1)?)),
            )
            .optional()
            .map_err(map_sqlite)?
            .unwrap_or((None, now_ms()));
        Ok(Some(PageEntry {
            node_id: node.to_string(),
            doc_id,
            parent_id: parent_doc_id(tree, parent),
            title: map_string(&meta, "title").unwrap_or_else(|| DEFAULT_PAGE_TITLE.to_owned()),
            icon: map_string(&meta, "icon").filter(|value| !value.is_empty()),
            pinned: map_bool(&meta, "pinned").unwrap_or(false),
            deleted_at: map_i64(&meta, "deleted_at").filter(|value| *value > 0),
            edited_after_delete: map_bool(&meta, "edited_after_delete").unwrap_or(false),
            opened_at: row.0,
            updated_at: row.1,
        }))
    }

    fn rebuild_page_indexes_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        workspace: &LoroDoc,
    ) -> Result<()> {
        let tree = workspace.get_tree("pages");
        let mut current_doc_ids = HashSet::new();
        for node in tree.get_nodes(true) {
            if let Some(entry) = self.page_entry_with_tx(tx, &tree, node.id, Some(node.parent))? {
                current_doc_ids.insert(entry.doc_id.clone());
                tx.execute(
                    "INSERT INTO page_index(doc_id,parent_id,title,icon,pinned,deleted_at,edited_after_delete,updated_at)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8)
                     ON CONFLICT(doc_id) DO UPDATE SET
                       parent_id=excluded.parent_id,
                       title=excluded.title,
                       icon=excluded.icon,
                       pinned=excluded.pinned,
                       deleted_at=excluded.deleted_at,
                       edited_after_delete=excluded.edited_after_delete,
                       updated_at=excluded.updated_at",
                    params![
                        entry.doc_id,
                        entry.parent_id,
                        entry.title,
                        entry.icon,
                        bool_int(entry.pinned),
                        entry.deleted_at,
                        bool_int(entry.edited_after_delete),
                        entry.updated_at
                    ],
                )
                .map_err(map_sqlite)?;
                tx.execute("DELETE FROM doc_fts WHERE doc_id=?1", params![entry.doc_id])
                    .map_err(map_sqlite)?;
                tx.execute(
                    "INSERT INTO doc_fts(doc_id,title,plain_text,content_hash)
                     SELECT doc_id,title,plain_text,content_hash FROM page_index WHERE doc_id=?1",
                    params![entry.doc_id],
                )
                .map_err(map_sqlite)?;
            }
        }
        let stale_ids = {
            let mut statement = tx
                .prepare("SELECT doc_id FROM page_index")
                .map_err(map_sqlite)?;
            let rows = statement
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(map_sqlite)?;
            let mut stale = Vec::new();
            for row in rows {
                let doc_id = row.map_err(map_sqlite)?;
                if !current_doc_ids.contains(&doc_id) {
                    stale.push(doc_id);
                }
            }
            stale
        };
        for doc_id in stale_ids {
            tx.execute("DELETE FROM page_index WHERE doc_id=?1", params![doc_id])
                .map_err(map_sqlite)?;
            tx.execute("DELETE FROM doc_fts WHERE doc_id=?1", params![doc_id])
                .map_err(map_sqlite)?;
        }
        Ok(())
    }

    fn page_entry_with_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        tree: &loro::LoroTree,
        node: TreeID,
        parent: Option<TreeParentId>,
    ) -> Result<Option<PageEntry>> {
        if tree.is_node_deleted(&node).map_err(map_loro)? {
            return Ok(None);
        }
        let meta = tree.get_meta(node).map_err(map_loro)?;
        let Some(doc_id) = map_string(&meta, "doc_id") else {
            return Ok(None);
        };
        let row = tx
            .query_row(
                "SELECT opened_at,updated_at FROM page_index WHERE doc_id=?1",
                params![doc_id],
                |row| Ok((row.get::<_, Option<i64>>(0)?, row.get::<_, i64>(1)?)),
            )
            .optional()
            .map_err(map_sqlite)?
            .unwrap_or((None, now_ms()));
        Ok(Some(PageEntry {
            node_id: node.to_string(),
            doc_id,
            parent_id: parent_doc_id(tree, parent),
            title: map_string(&meta, "title").unwrap_or_else(|| DEFAULT_PAGE_TITLE.to_owned()),
            icon: map_string(&meta, "icon").filter(|value| !value.is_empty()),
            pinned: map_bool(&meta, "pinned").unwrap_or(false),
            deleted_at: map_i64(&meta, "deleted_at").filter(|value| *value > 0),
            edited_after_delete: map_bool(&meta, "edited_after_delete").unwrap_or(false),
            opened_at: row.0,
            updated_at: row.1,
        }))
    }

    fn refresh_page_index_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        doc_id: &str,
        timestamp: i64,
    ) -> Result<()> {
        let snapshot: Vec<u8> = tx
            .query_row(
                "SELECT snapshot FROM docs WHERE doc_id=?1",
                params![doc_id],
                |row| row.get(0),
            )
            .map_err(map_sqlite)?;
        let doc = LoroDoc::from_snapshot(&snapshot).map_err(map_loro)?;
        let plain_text = extract_primary_text(&doc);
        let hash = sha256_hex(plain_text.as_bytes());
        tx.execute(
            "UPDATE page_index SET plain_text=?1,content_hash=?2,updated_at=?3 WHERE doc_id=?4",
            params![plain_text, hash, timestamp, doc_id],
        )
        .map_err(map_sqlite)?;
        tx.execute("DELETE FROM links WHERE src=?1", params![doc_id])
            .map_err(map_sqlite)?;
        for (dst, anchor) in crate::storage::extract_links_from_doc(&doc, &plain_text) {
            tx.execute(
                "INSERT OR IGNORE INTO links(src,dst,anchor) VALUES(?1,?2,?3)",
                params![doc_id, dst, anchor],
            )
            .map_err(map_sqlite)?;
        }
        crate::projection::insert_chunks_tx(tx, doc_id, &plain_text)?;
        tx.execute("DELETE FROM doc_fts WHERE doc_id=?1", params![doc_id])
            .map_err(map_sqlite)?;
        tx.execute(
            "INSERT INTO doc_fts(doc_id,title,plain_text,content_hash)
             SELECT doc_id,title,?1,?2 FROM page_index WHERE doc_id=?3",
            params![plain_text, hash, doc_id],
        )
        .map_err(map_sqlite)?;
        Ok(())
    }

    fn set_workspace_edited_after_delete_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        doc_id: &str,
    ) -> Result<()> {
        let snapshot: Vec<u8> = tx
            .query_row(
                "SELECT snapshot FROM docs WHERE doc_id='workspace'",
                [],
                |row| row.get(0),
            )
            .map_err(map_sqlite)?;
        let workspace = LoroDoc::from_snapshot(&snapshot).map_err(map_loro)?;
        let before_vv = workspace.oplog_vv();
        let tree = workspace.get_tree("pages");
        if let Some(node) = self.find_node_by_doc_id(&tree, doc_id)? {
            let meta = tree.get_meta(node).map_err(map_loro)?;
            insert_meta(&meta, "edited_after_delete", true)?;
            workspace.commit();
            let next = workspace.export(ExportMode::Snapshot).map_err(map_loro)?;
            tx.execute(
                "UPDATE docs SET snapshot=?1,snapshot_vv=?2,updated_at=?3 WHERE doc_id='workspace'",
                params![
                    next,
                    serde_json::to_vec(&workspace.oplog_vv()).map_err(map_json)?,
                    now_ms()
                ],
            )
            .map_err(map_sqlite)?;
            let update = workspace
                .export(ExportMode::updates(&before_vv))
                .map_err(map_loro)?;
            let batch_id = Ulid::new().to_string();
            tx.execute(
                "INSERT INTO doc_updates(doc_id,batch_id,bytes,origin,created_at) VALUES(?1,?2,?3,'local',?4)",
                params![WORKSPACE_DOC_ID, batch_id, update, now_ms()],
            )
            .map_err(map_sqlite)?;
            tx.execute(
                "INSERT OR IGNORE INTO outbox(batch_id,channel) VALUES(?1,'vps'),(?1,'koofr')",
                params![batch_id],
            )
            .map_err(map_sqlite)?;
        }
        Ok(())
    }

    fn repair_workspace_projection(&self) -> Result<()> {
        let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
        let before_vv = workspace.oplog_vv();
        let tree = workspace.get_tree("pages");
        let mut seen = HashSet::new();
        for node in tree.get_nodes(false) {
            if !seen.insert(node.id) {
                continue;
            }
            if let Some(TreeParentId::Node(parent)) = tree.parent(node.id) {
                let parent_missing =
                    !tree.contains(parent) || tree.is_node_deleted(&parent).map_err(map_loro)?;
                if parent_missing {
                    tree.mov(node.id, None).map_err(map_loro)?;
                    continue;
                }
            }
            let mut cursor = Some(node.id);
            let mut chain = HashSet::new();
            while let Some(current) = cursor {
                if !chain.insert(current) {
                    let tree = workspace.get_tree("pages");
                    tree.mov(current, None).map_err(map_loro)?;
                    break;
                }
                cursor = tree.parent(current).and_then(parent_to_node);
            }
        }
        self.persist_workspace_since(&workspace, &before_vv, "vps")
    }
}

fn create_schema(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value BLOB NOT NULL);
         CREATE TABLE IF NOT EXISTS docs (
           doc_id TEXT PRIMARY KEY,
           kind TEXT NOT NULL CHECK (kind IN ('workspace','page')),
           snapshot BLOB NOT NULL,
           snapshot_vv BLOB NOT NULL,
           schema_version INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS doc_updates (
           id INTEGER PRIMARY KEY,
           doc_id TEXT NOT NULL REFERENCES docs(doc_id),
           batch_id TEXT NOT NULL,
           bytes BLOB NOT NULL,
           origin TEXT NOT NULL CHECK (origin IN ('local','vps','koofr','import','restore')),
           created_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS outbox (
           batch_id TEXT NOT NULL,
           channel TEXT NOT NULL CHECK (channel IN ('vps','koofr')),
           acked_at INTEGER,
           ack_ref TEXT,
           PRIMARY KEY (batch_id, channel)
         );
         CREATE TABLE IF NOT EXISTS sync_cursors (
           channel TEXT NOT NULL,
           peer TEXT NOT NULL,
           cursor TEXT NOT NULL,
           PRIMARY KEY (channel, peer)
         );
         CREATE TABLE IF NOT EXISTS page_index (
           doc_id TEXT PRIMARY KEY,
           parent_id TEXT,
           title TEXT NOT NULL,
           icon TEXT,
           pinned INTEGER NOT NULL DEFAULT 0,
           deleted_at INTEGER,
           edited_after_delete INTEGER NOT NULL DEFAULT 0,
           plain_text TEXT NOT NULL DEFAULT '',
           content_hash TEXT NOT NULL DEFAULT '',
           opened_at INTEGER,
           updated_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS revisions (
           rev_id TEXT PRIMARY KEY,
           doc_id TEXT NOT NULL,
           reason TEXT NOT NULL,
           frontiers BLOB NOT NULL,
           snapshot BLOB,
           title TEXT NOT NULL,
           created_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS links (
           src TEXT NOT NULL,
           dst TEXT NOT NULL,
           anchor TEXT NOT NULL,
           PRIMARY KEY (src,dst,anchor)
         );
         CREATE TABLE IF NOT EXISTS blobs (
           sha256 TEXT PRIMARY KEY,
           mime TEXT NOT NULL,
           size INTEGER NOT NULL,
           width INTEGER,
           height INTEGER,
           present INTEGER NOT NULL,
           uploaded_vps INTEGER NOT NULL DEFAULT 0,
           uploaded_koofr INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS diagram_cache (
           cache_key TEXT PRIMARY KEY,
           engine TEXT NOT NULL,
           svg TEXT NOT NULL,
           last_used_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS chunks (
           chunk_id TEXT PRIMARY KEY,
           doc_id TEXT NOT NULL,
           heading_path TEXT NOT NULL,
           ord INTEGER NOT NULL,
           text TEXT NOT NULL,
           hash TEXT NOT NULL,
           embedding BLOB
         );
         CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(doc_id UNINDEXED, title, plain_text, content_hash, tokenize='trigram');
         CREATE INDEX IF NOT EXISTS idx_doc_updates_doc ON doc_updates(doc_id, id);
         CREATE INDEX IF NOT EXISTS idx_page_index_parent ON page_index(parent_id);
         CREATE INDEX IF NOT EXISTS idx_revisions_doc_created ON revisions(doc_id, created_at);",
    )
    .map_err(map_sqlite)
}

fn ensure_trigram_fts(conn: &rusqlite::Transaction<'_>) -> Result<()> {
    let definition = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='doc_fts'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(map_sqlite)?;
    let has_trigram = definition
        .as_deref()
        .map(|sql| {
            sql.chars()
                .filter(|character| !character.is_ascii_whitespace())
                .collect::<String>()
                .to_ascii_lowercase()
                .contains("tokenize='trigram'")
        })
        .unwrap_or(false);
    if has_trigram {
        return Ok(());
    }
    conn.execute_batch("DROP TABLE IF EXISTS doc_fts;")
        .map_err(map_sqlite)?;
    conn.execute_batch(
        "CREATE VIRTUAL TABLE doc_fts USING fts5(
           doc_id UNINDEXED, title, plain_text, content_hash, tokenize='trigram'
         );",
    )
    .map_err(map_sqlite)?;
    conn.execute(
        "INSERT INTO doc_fts(doc_id,title,plain_text,content_hash)
         SELECT doc_id,title,plain_text,content_hash FROM page_index",
        [],
    )
    .map_err(map_sqlite)?;
    Ok(())
}

fn ensure_column(
    conn: &rusqlite::Transaction<'_>,
    table: &str,
    column: &str,
    definition: &str,
) -> Result<()> {
    let exists = conn
        .query_row(
            "SELECT 1 FROM pragma_table_info(?1) WHERE name=?2",
            params![table, column],
            |_row| Ok(true),
        )
        .optional()
        .map_err(map_sqlite)?
        .unwrap_or(false);
    if exists {
        return Ok(());
    }
    conn.execute_batch(&format!(
        "ALTER TABLE {table} ADD COLUMN {column} {definition}"
    ))
    .map_err(map_sqlite)
}

fn insert_page_index_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace: &LoroDoc,
    node: TreeID,
    now: i64,
) -> Result<()> {
    let tree = workspace.get_tree("pages");
    let meta = tree.get_meta(node).map_err(map_loro)?;
    let doc_id = map_string(&meta, "doc_id")
        .ok_or(CoreError::Integrity("page metadata missing id".to_owned()))?;
    tx.execute(
        "INSERT INTO page_index(doc_id,parent_id,title,icon,pinned,deleted_at,edited_after_delete,plain_text,content_hash,opened_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,'',?8,NULL,?9)
         ON CONFLICT(doc_id) DO UPDATE SET
           parent_id=excluded.parent_id,
           title=excluded.title,
           icon=excluded.icon,
           pinned=excluded.pinned,
           deleted_at=excluded.deleted_at,
           edited_after_delete=excluded.edited_after_delete,
           updated_at=excluded.updated_at",
        params![
            doc_id,
            parent_doc_id(&tree, tree.parent(node)),
            map_string(&meta, "title").unwrap_or_else(|| DEFAULT_PAGE_TITLE.to_owned()),
            map_string(&meta, "icon").filter(|value| !value.is_empty()),
            bool_int(map_bool(&meta, "pinned").unwrap_or(false)),
            map_i64(&meta, "deleted_at").filter(|value| *value > 0),
            bool_int(map_bool(&meta, "edited_after_delete").unwrap_or(false)),
            empty_hash(),
            now
        ],
    )
    .map_err(map_sqlite)?;
    tx.execute("DELETE FROM doc_fts WHERE doc_id=?1", params![doc_id])
        .map_err(map_sqlite)?;
    tx.execute(
        "INSERT INTO doc_fts(doc_id,title,plain_text,content_hash)
         SELECT doc_id,title,plain_text,content_hash FROM page_index WHERE doc_id=?1",
        params![doc_id],
    )
    .map_err(map_sqlite)?;
    Ok(())
}

fn revision_from_row(row: &Row<'_>) -> rusqlite::Result<RevisionRecord> {
    Ok(RevisionRecord {
        rev_id: row.get(0)?,
        doc_id: row.get(1)?,
        reason: row.get(2)?,
        frontiers: row.get(3)?,
        snapshot: row.get(4)?,
        title: row.get(5)?,
        created_at: row.get(6)?,
    })
}

fn insert_meta<T: Into<LoroValue>>(meta: &loro::LoroMap, key: &str, value: T) -> Result<()> {
    meta.insert(key, value).map_err(map_loro)
}

fn map_value(meta: &loro::LoroMap, key: &str) -> Option<LoroValue> {
    meta.get(key).map(|value| value.get_deep_value())
}

fn map_string(meta: &loro::LoroMap, key: &str) -> Option<String> {
    match map_value(meta, key) {
        Some(LoroValue::String(value)) => Some(value.to_string()),
        _ => None,
    }
}

fn map_bool(meta: &loro::LoroMap, key: &str) -> Option<bool> {
    match map_value(meta, key) {
        Some(LoroValue::Bool(value)) => Some(value),
        _ => None,
    }
}

fn map_i64(meta: &loro::LoroMap, key: &str) -> Option<i64> {
    match map_value(meta, key) {
        Some(LoroValue::I64(value)) => Some(value),
        Some(LoroValue::Double(value)) => Some(value as i64),
        _ => None,
    }
}

fn parent_to_node(parent: TreeParentId) -> Option<TreeID> {
    match parent {
        TreeParentId::Node(node) => Some(node),
        _ => None,
    }
}

fn parent_doc_id(tree: &loro::LoroTree, parent: Option<TreeParentId>) -> Option<String> {
    let node = parent.and_then(parent_to_node)?;
    let meta = tree.get_meta(node).ok()?;
    map_string(&meta, "doc_id")
}

fn is_descendant(tree: &loro::LoroTree, possible_descendant: TreeID, ancestor: TreeID) -> bool {
    let mut cursor = Some(possible_descendant);
    let mut seen = HashSet::new();
    while let Some(node) = cursor {
        if node == ancestor {
            return true;
        }
        if !seen.insert(node) {
            return true;
        }
        cursor = tree.parent(node).and_then(parent_to_node);
    }
    false
}

pub(crate) fn extract_primary_text(doc: &LoroDoc) -> String {
    if let Some(blocks) = crate::projection::editor_blocks(doc) {
        return blocks.join("\n");
    }
    let value = doc.get_deep_value().to_json_value();
    for key in ["content", "text"] {
        if let Some(text) = value.get(key).and_then(serde_json::Value::as_str) {
            return String::from(text);
        }
    }
    let mut output = String::new();
    collect_strings(&value, &mut output);
    output
}

fn collect_strings(value: &serde_json::Value, output: &mut String) {
    match value {
        serde_json::Value::String(text) => {
            if !output.is_empty() {
                output.push('\n');
            }
            output.push_str(text);
        }
        serde_json::Value::Array(values) => {
            for value in values {
                collect_strings(value, output);
            }
        }
        serde_json::Value::Object(values) => {
            for value in values.values() {
                collect_strings(value, output);
            }
        }
        _ => {}
    }
}

pub(crate) fn extract_links(text: &str) -> Vec<(String, String)> {
    let mut links = Vec::new();
    let mut cursor = 0_usize;
    while let Some(start_offset) = text.get(cursor..).and_then(|value| value.find("[[")) {
        let start = cursor.saturating_add(start_offset).saturating_add(2);
        let Some(end_offset) = text.get(start..).and_then(|value| value.find("]]")) else {
            break;
        };
        let end = start.saturating_add(end_offset);
        let raw = text.get(start..end).unwrap_or_default();
        let mut parts = raw.splitn(2, '|');
        let destination_part = parts.next().unwrap_or_default().trim();
        let supplied_anchor = parts
            .next()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let mut destination = destination_part;
        let mut heading = "";
        if let Some((base, fragment)) = destination_part.split_once('#') {
            destination = base.trim();
            heading = fragment.trim();
        }
        let fallback_anchor = if heading.is_empty() {
            destination
        } else {
            heading
        };
        let anchor = supplied_anchor.unwrap_or(fallback_anchor);
        if !destination.is_empty() {
            links.push((destination.to_owned(), anchor.to_owned()));
        }
        cursor = end.saturating_add(2);
    }
    links
}

pub(crate) fn extract_links_from_doc(doc: &LoroDoc, text: &str) -> Vec<(String, String)> {
    let mut links = extract_links(text);
    let value = doc.get_deep_value().to_json_value();
    collect_structured_links(&value, &mut links);
    if let Some(container) = doc.try_get_map("doc") {
        collect_editor_links(loro::Container::Map(container), &mut links);
    }
    let mut unique = HashSet::new();
    links.retain(|link| unique.insert(link.clone()));
    links
}

fn collect_editor_links(container: loro::Container, links: &mut Vec<(String, String)>) {
    let mut visit = |value| {
        if let loro::ValueOrContainer::Container(child) = value {
            collect_editor_links(child, links);
        }
    };
    match container {
        loro::Container::Map(map) => {
            if let Some(children) = map.get("children") {
                visit(children);
            }
        }
        loro::Container::List(list) => list.for_each(visit),
        loro::Container::Text(text) => {
            for delta in text.to_delta() {
                let loro::TextDelta::Insert {
                    attributes: Some(attrs),
                    ..
                } = delta
                else {
                    continue;
                };
                let Some(LoroValue::Map(mention)) = attrs.get("page_mention") else {
                    continue;
                };
                let Some(LoroValue::String(id)) = mention.get("page_id") else {
                    continue;
                };
                let anchor = match mention.get("anchor").or_else(|| mention.get("label")) {
                    Some(LoroValue::String(value)) if !value.is_empty() => value.as_str(),
                    _ => id.as_str(),
                };
                if !id.is_empty() {
                    links.push((String::from(id.as_str()), String::from(anchor)));
                }
            }
        }
        _ => {}
    }
}

fn collect_structured_links(value: &serde_json::Value, links: &mut Vec<(String, String)>) {
    match value {
        serde_json::Value::Array(values) => {
            for child in values {
                collect_structured_links(child, links);
            }
        }
        serde_json::Value::Object(values) => {
            let kind = values
                .get("type")
                .and_then(serde_json::Value::as_str)
                .or_else(|| values.get("mark").and_then(serde_json::Value::as_str));
            if kind == Some("page_mention") {
                let attrs = values.get("attrs").and_then(serde_json::Value::as_object);
                let destination = attrs
                    .and_then(|map| map.get("page_id"))
                    .and_then(serde_json::Value::as_str)
                    .or_else(|| {
                        attrs
                            .and_then(|map| map.get("doc_id"))
                            .and_then(serde_json::Value::as_str)
                    })
                    .or_else(|| values.get("page_id").and_then(serde_json::Value::as_str));
                if let Some(destination) = destination.filter(|value| !value.is_empty()) {
                    let anchor = attrs
                        .and_then(|map| map.get("anchor").or_else(|| map.get("label")))
                        .and_then(serde_json::Value::as_str)
                        .or_else(|| values.get("anchor").and_then(serde_json::Value::as_str))
                        .or_else(|| values.get("label").and_then(serde_json::Value::as_str))
                        .unwrap_or(destination);
                    links.push((destination.to_owned(), anchor.to_owned()));
                }
            }
            for child in values.values() {
                collect_structured_links(child, links);
            }
        }
        _ => {}
    }
}

fn validate_text(value: &str) -> Result<()> {
    if value.contains('\0') {
        Err(CoreError::InvalidInput("text contains NUL".to_owned()))
    } else {
        Ok(())
    }
}

fn validate_id(value: &str) -> Result<()> {
    if value.is_empty() || value.contains('\0') {
        Err(CoreError::InvalidInput("invalid identifier".to_owned()))
    } else {
        Ok(())
    }
}

fn bool_int(value: bool) -> i64 {
    if value {
        1
    } else {
        0
    }
}

fn empty_hash() -> String {
    sha256_hex(&[])
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| i64::try_from(duration.as_millis()).ok())
        .unwrap_or(0)
}

fn sql_path(path: &Path) -> Result<String> {
    path.to_str()
        .map(|value| value.replace('\'', "''"))
        .ok_or_else(|| CoreError::InvalidInput("database path is not valid UTF-8".to_owned()))
}

fn map_sqlite(error: rusqlite::Error) -> CoreError {
    CoreError::Storage(error.to_string())
}

fn map_loro(error: impl std::fmt::Display) -> CoreError {
    CoreError::Loro(error.to_string())
}

fn map_json(error: serde_json::Error) -> CoreError {
    CoreError::Storage(error.to_string())
}

pub(crate) fn map_io(error: std::io::Error) -> CoreError {
    CoreError::Io(error.to_string())
}

// Match equal blocks in document order while retaining repeated occurrences.
fn diff_blocks(old: &[String], new: &[String]) -> Vec<DiffBlock> {
    let mut positions = HashMap::<&str, Vec<usize>>::new();
    for (index, text) in old.iter().enumerate() {
        positions.entry(text).or_default().push(index);
    }
    let mut result = Vec::new();
    let mut remaining = old.iter();
    let mut consumed = 0;
    for text in new {
        let matched = positions.get(text.as_str()).and_then(|indices| {
            indices
                .get(indices.partition_point(|index| *index < consumed))
                .copied()
        });
        if let Some(index) = matched {
            result.extend(
                remaining
                    .by_ref()
                    .take(index - consumed)
                    .map(|text| DiffBlock {
                        kind: DiffKind::Removed,
                        text: text.clone(),
                    }),
            );
            remaining.next();
            consumed = index + 1;
        }
        result.push(DiffBlock {
            kind: if matched.is_some() {
                DiffKind::Unchanged
            } else {
                DiffKind::Added
            },
            text: text.clone(),
        });
    }
    result.extend(remaining.map(|text| DiffBlock {
        kind: DiffKind::Removed,
        text: text.clone(),
    }));
    result
}

impl VaultStorage {
    pub(crate) fn persist_import(
        &self,
        tx: &rusqlite::Transaction<'_>,
        parent: Option<&str>,
        pages: &[crate::importer::ImportPage],
        update_tree: bool,
    ) -> Result<()> {
        let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
        let start = workspace.oplog_vv();
        let tree = workspace.get_tree("pages");
        tree.enable_fractional_index(0);
        let timestamp = now_ms();
        let mut protected = HashSet::new();
        if let Some(id) = parent {
            self.import_revision(tx, id, &self.load_loro(id)?, timestamp)?;
            protected.insert(id);
        }
        let mut nodes = HashMap::new();
        for page in pages {
            validate_text(&page.title)?;
            let node = if page.existing {
                self.find_node(&tree, Some(&page.id))?
                    .ok_or(CoreError::NotFound)?
            } else {
                let parent = match page.parent.as_deref() {
                    Some(id) if nodes.contains_key(id) => nodes.get(id).copied(),
                    id => self.find_node(&tree, id)?,
                };
                let node = tree.create(parent).map_err(map_loro)?;
                let meta = tree.get_meta(node).map_err(map_loro)?;
                insert_meta(&meta, "doc_id", page.id.as_str())?;
                insert_meta(&meta, "title", page.title.as_str())?;
                insert_meta(&meta, "icon", String::new())?;
                insert_meta(&meta, "pinned", false)?;
                insert_meta(&meta, "deleted_at", 0_i64)?;
                insert_meta(&meta, "edited_after_delete", false)?;
                node
            };
            nodes.insert(page.id.as_str(), node);
            if page.existing && page.document.is_none() && !update_tree {
                continue;
            }
            let document = if page.existing {
                if self.load_document_state(&page.id)?.read_only {
                    return Err(CoreError::InvalidInput(
                        "document schema is newer than this client".into(),
                    ));
                }
                let document = self.load_loro(&page.id)?;
                if protected.insert(page.id.as_str()) {
                    self.import_revision(tx, &page.id, &document, timestamp)?;
                }
                document
            } else {
                LoroDoc::new()
            };
            let before = document.oplog_vv();
            if let Some(ast) = &page.document {
                crate::projection::replace_document_ast(&document, ast)?;
            }
            let snapshot = document.export(ExportMode::Snapshot).map_err(map_loro)?;
            let vv = serde_json::to_vec(&document.oplog_vv()).map_err(map_json)?;
            tx.execute(
                "INSERT INTO docs(doc_id,kind,snapshot,snapshot_vv,schema_version,updated_at)
                 VALUES(?1,'page',?2,?3,?4,?5)
                 ON CONFLICT(doc_id) DO UPDATE SET snapshot=excluded.snapshot,
                   snapshot_vv=excluded.snapshot_vv,updated_at=excluded.updated_at",
                params![
                    page.id,
                    snapshot,
                    vv,
                    crate::schema_gen::SCHEMA_VERSION,
                    timestamp
                ],
            )
            .map_err(map_sqlite)?;
            if page.existing && update_tree {
                let parent = self.find_node(&tree, page.parent.as_deref())?;
                if tree.parent(node).and_then(parent_to_node) != parent {
                    tree.mov(node, parent).map_err(map_loro)?;
                }
                let meta = tree.get_meta(node).map_err(map_loro)?;
                if map_i64(&meta, "deleted_at").is_some_and(|value| value > 0) {
                    insert_meta(&meta, "deleted_at", 0_i64)?;
                    insert_meta(&meta, "edited_after_delete", false)?;
                }
                if map_string(&meta, "title").as_deref() != Some(page.title.as_str()) {
                    insert_meta(&meta, "title", page.title.as_str())?;
                }
            }
            if !page.existing || update_tree {
                insert_page_index_tx(tx, &workspace, node, timestamp)?;
            }
            insert_import_update(tx, &page.id, &document, &before, timestamp)?;
            self.refresh_page_index_tx(tx, &page.id, timestamp)?;
        }
        workspace.commit();
        if workspace.oplog_vv() != start {
            let snapshot = workspace.export(ExportMode::Snapshot).map_err(map_loro)?;
            let vv = serde_json::to_vec(&workspace.oplog_vv()).map_err(map_json)?;
            tx.execute(
                "UPDATE docs SET snapshot=?1,snapshot_vv=?2,updated_at=?3 WHERE doc_id=?4",
                params![snapshot, vv, timestamp, WORKSPACE_DOC_ID],
            )
            .map_err(map_sqlite)?;
            insert_import_update(tx, WORKSPACE_DOC_ID, &workspace, &start, timestamp)?;
        }
        Ok(())
    }

    fn import_revision(
        &self,
        tx: &rusqlite::Transaction<'_>,
        id: &str,
        document: &LoroDoc,
        timestamp: i64,
    ) -> Result<()> {
        let snapshot = document.export(ExportMode::Snapshot).map_err(map_loro)?;
        let frontiers = serde_json::to_vec(&document.state_frontiers().iter().collect::<Vec<_>>())
            .map_err(map_json)?;
        tx.execute(
            "INSERT INTO revisions(rev_id,doc_id,reason,frontiers,snapshot,title,created_at)
             SELECT ?1,doc_id,'pre_import',?2,?3,title,?4 FROM page_index WHERE doc_id=?5",
            params![Ulid::new().to_string(), frontiers, snapshot, timestamp, id],
        )
        .map_err(map_sqlite)?;
        Ok(())
    }
}

fn insert_import_update(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    doc: &LoroDoc,
    before: &VersionVector,
    timestamp: i64,
) -> Result<()> {
    if doc.oplog_vv() == *before {
        return Ok(());
    }
    let update = doc.export(ExportMode::updates(before)).map_err(map_loro)?;
    let batch = Ulid::new().to_string();
    tx.execute(
        "INSERT INTO doc_updates(doc_id,batch_id,bytes,origin,created_at) VALUES(?1,?2,?3,'import',?4)",
        params![id,batch,update,timestamp],
    ).map_err(map_sqlite)?;
    tx.execute(
        "INSERT INTO outbox(batch_id,channel) VALUES(?1,'vps'),(?1,'koofr')",
        params![batch],
    )
    .map_err(map_sqlite)?;
    Ok(())
}
