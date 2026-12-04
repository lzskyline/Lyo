//! SQLite WAL storage and the workspace LoroTree.

use crate::crdt::{DocumentState, PageEntry, RevisionRecord};
use crate::sync::SyncChannel;
use crate::{CoreError, DiffBlock, DiffKind, Result, VaultStatus};
use loro::{ExportMode, LoroDoc, LoroValue, ToJson, TreeID, TreeParentId, VersionVector};
use lyo_sync_proto::{SyncBatch, SyncEntry};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, Connection, OptionalExtension, Row};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use ulid::Ulid;

pub(crate) const CURRENT_DB_SCHEMA_VERSION: i64 = 5;
const WORKSPACE_DOC_ID: &str = "workspace";
const AUTO_REVISION_MIN_INTERVAL_MS: i64 = 60 * 60 * 1_000;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrashPageMode {
    WithChildren,
    OnlyThis,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct BulkDeletePolicy {
    pub max_pages_per_minute: usize,
    pub min_doc_delete_ratio_percent: u8,
    pub min_doc_delete_chars: usize,
}

impl Default for BulkDeletePolicy {
    fn default() -> Self {
        Self {
            max_pages_per_minute: 20,
            min_doc_delete_ratio_percent: 50,
            min_doc_delete_chars: 500,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct BulkDeleteAlert {
    pub alert_id: String,
    pub kind: String,
    pub affected_doc_ids: Vec<String>,
    pub revision_ids: Vec<String>,
    pub deleted_pages: usize,
    pub chars_removed: usize,
    pub created_at: i64,
    pub dismissed: bool,
}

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
    /// Update the stable identity attached to newly created sync batches.
    pub fn set_device_id(&self, device_id: &str) -> Result<()> {
        validate_id(device_id)?;
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        tx.execute(
            "INSERT INTO meta(key,value) VALUES('device_id',?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![device_id.as_bytes()],
        )
        .map_err(map_sqlite)?;
        tx.commit().map_err(map_sqlite)
    }

    pub fn vault_status(&self) -> Result<VaultStatus> {
        let (pending_outbox, last_ack_at) = self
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
        let bool_meta = |key: &str, default: bool| -> Result<bool> {
            Ok(meta(key)?
                .map(|value| value == "1" || value.eq_ignore_ascii_case("true"))
                .unwrap_or(default))
        };
        Ok(VaultStatus {
            sync_state: String::from(if bool_meta("sync_read_only", false)? {
                "read_only"
            } else if pending_outbox == 0 {
                "synced"
            } else {
                "pending"
            }),
            pending_outbox,
            last_sync_at: timestamp("last_sync_at")?.or(last_ack_at),
            last_snapshot_at: timestamp("last_snapshot_at")?,
            last_backup_at: timestamp("last_backup_at")?,
            vps_healthy: bool_meta("vps_healthy", false)?,
            koofr_healthy: bool_meta("koofr_healthy", false)?,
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
        ensure_column(&tx, "page_index", "node_id", "TEXT NOT NULL DEFAULT ''")?;
        ensure_column(&tx, "page_index", "plain_text", "TEXT NOT NULL DEFAULT ''")?;
        ensure_column(
            &tx,
            "page_index",
            "content_hash",
            "TEXT NOT NULL DEFAULT ''",
        )?;
        ensure_column(&tx, "page_index", "opened_at", "INTEGER")?;
        ensure_column(
            &tx,
            "doc_updates",
            "schema_version",
            "INTEGER NOT NULL DEFAULT 1",
        )?;
        ensure_column(&tx, "doc_updates", "pending", "INTEGER NOT NULL DEFAULT 0")?;
        ensure_column(
            &tx,
            "doc_updates",
            "blob_refs",
            "TEXT NOT NULL DEFAULT '[]'",
        )?;
        if current < CURRENT_DB_SCHEMA_VERSION {
            tx.execute(
                "DELETE FROM outbox WHERE NOT EXISTS (
                SELECT 1 FROM doc_updates WHERE doc_updates.batch_id=outbox.batch_id
                AND origin IN ('local','import','restore')
             )",
                [],
            )
            .map_err(map_sqlite)?;
            if current > 0 {
                backfill_local_asset_refs(&tx)?;
            }
        }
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

        self.ensure_workspace()?;
        if current < CURRENT_DB_SCHEMA_VERSION {
            self.backfill_page_index_node_ids()?;
        }
        Ok(())
    }

    fn backfill_page_index_node_ids(&self) -> Result<()> {
        let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
        let tree = workspace.get_tree("pages");
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        for node in tree.get_nodes(true) {
            if tree.is_node_deleted(&node.id).map_err(map_loro)? {
                continue;
            }
            let meta = tree.get_meta(node.id).map_err(map_loro)?;
            let Some(doc_id) = map_string(&meta, "doc_id") else {
                continue;
            };
            tx.execute(
                "UPDATE page_index SET node_id=?1 WHERE doc_id=?2",
                params![node.id.to_string(), doc_id],
            )
            .map_err(map_sqlite)?;
        }
        tx.commit().map_err(map_sqlite)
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
        self.load_document_state_with_max_schema(doc_id, self.max_write_schema()?)
    }

    pub fn load_document_state_with_max_schema(
        &self,
        doc_id: &str,
        max_schema: u32,
    ) -> Result<DocumentState> {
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
            read_only: schema_version > max_schema,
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
        self.check_page_write_schema(doc_id)?;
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
        self.soft_delete_page_with_policy(doc_id, deleted_at, &BulkDeletePolicy::default())
    }

    pub fn soft_delete_page_with_policy(
        &self,
        doc_id: &str,
        deleted_at: i64,
        policy: &BulkDeletePolicy,
    ) -> Result<()> {
        self.trash_page(doc_id, deleted_at, None, policy)
    }

    pub fn soft_delete_page_with_mode(
        &self,
        doc_id: &str,
        deleted_at: i64,
        mode: TrashPageMode,
    ) -> Result<()> {
        if deleted_at <= 0 {
            return Err(CoreError::InvalidInput("invalid timestamp".to_owned()));
        }
        self.trash_page(doc_id, deleted_at, Some(mode), &BulkDeletePolicy::default())
    }

    fn trash_page(
        &self,
        doc_id: &str,
        deleted_at: i64,
        mode: Option<TrashPageMode>,
        policy: &BulkDeletePolicy,
    ) -> Result<()> {
        if deleted_at < 0 {
            return Err(CoreError::InvalidInput("invalid timestamp".to_owned()));
        }
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        self.check_page_write_schema(doc_id)?;
        let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
        let before = workspace.oplog_vv();
        let tree = workspace.get_tree("pages");
        let node = self
            .find_node_by_doc_id(&tree, doc_id)?
            .ok_or(CoreError::NotFound)?;
        let meta = tree.get_meta(node).map_err(map_loro)?;
        if mode.is_some() && page_deleted_at(&meta).is_some() {
            return Ok(());
        }

        let mut targets = vec![node];
        let batch_timestamp = if let Some(mode) = mode {
            let mut used_timestamps = HashSet::new();
            for entry in tree.get_nodes(false) {
                let meta = tree.get_meta(entry.id).map_err(map_loro)?;
                if let Some(timestamp) = page_deleted_at(&meta) {
                    used_timestamps.insert(timestamp);
                } else if mode == TrashPageMode::WithChildren
                    && entry.id != node
                    && is_descendant(&tree, entry.id, node)
                {
                    targets.push(entry.id);
                }
            }

            if mode == TrashPageMode::OnlyThis {
                tree.enable_fractional_index(0);
                let mut previous = node;
                for child in tree.children(node).unwrap_or_default() {
                    tree.mov_after(child, previous).map_err(map_loro)?;
                    previous = child;
                }
            }

            // A timestamp also identifies a batch. Avoid merging two local actions
            // when the clock has not advanced since the previous deletion.
            let mut candidate = deleted_at;
            while used_timestamps.contains(&candidate) {
                candidate = candidate.checked_add(1).ok_or_else(|| {
                    CoreError::InvalidInput("trash timestamp exhausted".to_owned())
                })?;
            }
            candidate
        } else {
            deleted_at
        };

        for target in targets {
            let meta = tree.get_meta(target).map_err(map_loro)?;
            let id = map_string(&meta, "doc_id")
                .ok_or_else(|| CoreError::Integrity("page metadata missing id".to_owned()))?;
            if target != node {
                self.check_page_write_schema(&id)?;
            }
            let document = self.load_loro(&id)?;
            insert_meta(
                &meta,
                "delete_vv",
                serde_json::to_string(&document.oplog_vv()).map_err(map_json)?,
            )?;
            insert_meta(&meta, "deleted_at", batch_timestamp)?;
            insert_meta(&meta, "edited_after_delete", false)?;
        }

        workspace.commit();
        self.guard_page_deletions_tx(&tx, &workspace, deleted_at, policy)?;
        self.persist_workspace_tx(&tx, &workspace, &before, "local")?;
        tx.commit().map_err(map_sqlite)
    }

    pub fn restore_page(&self, doc_id: &str) -> Result<()> {
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        self.check_page_write_schema(doc_id)?;
        let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
        let before = workspace.oplog_vv();
        let tree = workspace.get_tree("pages");
        let node = self
            .find_node_by_doc_id(&tree, doc_id)?
            .ok_or(CoreError::NotFound)?;
        let meta = tree.get_meta(node).map_err(map_loro)?;
        let Some(deleted_at) = page_deleted_at(&meta) else {
            return Ok(());
        };

        let mut restored = Vec::new();
        for entry in tree.get_nodes(false) {
            if !is_descendant(&tree, entry.id, node) {
                continue;
            }
            let meta = tree.get_meta(entry.id).map_err(map_loro)?;
            if page_deleted_at(&meta) == Some(deleted_at) {
                if entry.id != node {
                    let id = map_string(&meta, "doc_id").ok_or_else(|| {
                        CoreError::Integrity("page metadata missing id".to_owned())
                    })?;
                    self.check_page_write_schema(&id)?;
                }
                insert_meta(&meta, "deleted_at", 0_i64)?;
                insert_meta(&meta, "edited_after_delete", false)?;
                restored.push(entry.id);
            }
        }

        tree.enable_fractional_index(0);
        for restored_node in restored {
            let parent = tree.parent(restored_node).and_then(parent_to_node);
            let visible = nearest_live_parent(&tree, parent)?;
            if visible != parent {
                tree.mov(restored_node, visible).map_err(map_loro)?;
            }
        }

        workspace.commit();
        self.persist_workspace_tx(&tx, &workspace, &before, "local")?;
        tx.commit().map_err(map_sqlite)
    }

    pub fn purge_expired_trash(&self, now_ms: i64, retention_days: i64) -> Result<Vec<String>> {
        if now_ms < 0 || retention_days < 0 {
            return Err(CoreError::InvalidInput(
                "invalid retention arguments".to_owned(),
            ));
        }
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        let cutoff = now_ms.saturating_sub(retention_days.saturating_mul(86_400_000));
        let protected: HashSet<_> = self
            .list_bulk_delete_alerts()?
            .into_iter()
            .filter(|alert| !alert.dismissed)
            .flat_map(|alert| alert.affected_doc_ids)
            .collect();
        let rows = self.list_trash()?;
        let expired = rows
            .into_iter()
            .filter(|page| {
                page.deleted_at.is_some_and(|value| value <= cutoff)
                    && !protected.contains(&page.doc_id)
            })
            .map(|page| page.doc_id)
            .collect::<Vec<_>>();
        if expired.is_empty() {
            return Ok(expired);
        }
        let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
        let before_vv = workspace.oplog_vv();
        let tree = workspace.get_tree("pages");
        let expired_ids: HashSet<_> = expired.iter().map(String::as_str).collect();
        let nodes = tree.get_nodes(false);
        let mut expired_nodes = HashSet::new();
        for entry in &nodes {
            let meta = tree.get_meta(entry.id).map_err(map_loro)?;
            if map_string(&meta, "doc_id")
                .is_some_and(|doc_id| expired_ids.contains(doc_id.as_str()))
            {
                expired_nodes.insert(entry.id);
            }
        }
        tree.enable_fractional_index(0);
        for entry in nodes
            .iter()
            .filter(|node| !expired_nodes.contains(&node.id))
        {
            let parent = parent_to_node(entry.parent);
            if parent.is_some_and(|id| expired_nodes.contains(&id)) {
                let visible = nearest_live_parent(&tree, parent)?;
                tree.mov(entry.id, visible).map_err(map_loro)?;
            }
        }
        // At this point every link from an expired node to a retained node
        // has been removed. Deleting a node can only tombstone expired pages.
        for entry in nodes {
            if expired_nodes.contains(&entry.id)
                && !tree.is_node_deleted(&entry.id).map_err(map_loro)?
            {
                tree.delete(entry.id).map_err(map_loro)?;
            }
        }
        for doc_id in &expired {
            tx.execute("DELETE FROM page_index WHERE doc_id=?1", params![doc_id])
                .map_err(map_sqlite)?;
            tx.execute(
                "DELETE FROM outbox WHERE batch_id IN (SELECT batch_id FROM doc_updates WHERE doc_id=?1)
                 AND NOT EXISTS (SELECT 1 FROM doc_updates WHERE batch_id=outbox.batch_id AND doc_id<>?1)",
                params![doc_id],
            ).map_err(map_sqlite)?;
            tx.execute("DELETE FROM doc_updates WHERE doc_id=?1", params![doc_id])
                .map_err(map_sqlite)?;
            tx.execute("DELETE FROM links WHERE src=?1 OR dst=?1", params![doc_id])
                .map_err(map_sqlite)?;
            tx.execute(
                "DELETE FROM revisions WHERE doc_id=?1 AND reason <> 'pre_bulk_delete'",
                params![doc_id],
            )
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
        self.rebuild_page_indexes_tx(&tx, &workspace)?;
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

    pub(crate) fn all_page_entries_for_rebuild(&self) -> Result<Vec<PageEntry>> {
        let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
        let tree = workspace.get_tree("pages");
        let mut entries = Vec::new();
        for node in tree.get_nodes(true) {
            if let Some(entry) = self.page_entry(&tree, node.id, Some(node.parent))? {
                entries.push(entry);
            }
        }
        Ok(entries)
    }

    pub fn list_trash(&self) -> Result<Vec<PageEntry>> {
        self.list_indexed_pages(
            "WHERE deleted_at IS NOT NULL ORDER BY deleted_at ASC, rowid ASC LIMIT ?1",
            -1,
        )
    }

    pub fn list_recent(&self, limit: usize) -> Result<Vec<PageEntry>> {
        let limit = i64::try_from(limit)
            .map_err(|_| CoreError::InvalidInput(String::from("recent page limit is too large")))?;
        self.list_indexed_pages(
            "WHERE deleted_at IS NULL AND opened_at IS NOT NULL
             ORDER BY opened_at DESC, rowid ASC LIMIT ?1",
            limit,
        )
    }

    fn list_indexed_pages(&self, filter_order_limit: &str, limit: i64) -> Result<Vec<PageEntry>> {
        let sql = format!(
            "SELECT node_id,doc_id,parent_id,title,icon,pinned,deleted_at,edited_after_delete,opened_at,updated_at
             FROM page_index {filter_order_limit}"
        );
        let mut statement = self.conn.prepare(&sql).map_err(map_sqlite)?;
        let rows = statement
            .query_map(params![limit], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, bool>(5)?,
                    row.get::<_, Option<i64>>(6)?,
                    row.get::<_, bool>(7)?,
                    row.get::<_, Option<i64>>(8)?,
                    row.get::<_, i64>(9)?,
                ))
            })
            .map_err(map_sqlite)?;
        let mut entries = Vec::new();
        for row in rows {
            let (
                node_id,
                doc_id,
                parent_id,
                title,
                icon,
                pinned,
                deleted_at,
                edited_after_delete,
                opened_at,
                updated_at,
            ) = row.map_err(map_sqlite)?;
            entries.push(PageEntry {
                node_id,
                doc_id,
                parent_id,
                title,
                icon: icon.filter(|value| !value.is_empty()),
                pinned,
                deleted_at,
                edited_after_delete,
                opened_at,
                updated_at,
            });
        }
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
        self.apply_document_update_with_schema(doc_id, batch_id, update_bytes, origin, 1)
    }

    pub fn apply_document_update_with_schema(
        &self,
        doc_id: &str,
        batch_id: &str,
        update_bytes: &[u8],
        origin: &str,
        incoming_schema_version: u32,
    ) -> Result<()> {
        self.persist_document_update(
            batch_id,
            SyncEntry {
                doc_id: doc_id.into(),
                schema_version: incoming_schema_version,
                update_bytes: update_bytes.to_vec(),
            },
            origin,
            now_ms(),
            false,
        )
        .map(|_| ())
    }

    /// 保存本地更新，并在满足最小间隔时创建 `reason="auto"` 版本。
    /// 返回是否创建了自动版本（调用方据此决定是否立即 prune）。
    pub fn save_document_update(
        &self,
        doc_id: &str,
        batch_id: &str,
        update_bytes: &[u8],
        origin: &str,
        timestamp: i64,
    ) -> Result<bool> {
        self.persist_document_update(
            batch_id,
            SyncEntry {
                doc_id: doc_id.into(),
                schema_version: 1,
                update_bytes: update_bytes.to_vec(),
            },
            origin,
            timestamp,
            true,
        )
    }

    pub fn save_document_update_with_change(
        &self,
        doc_id: &str,
        batch_id: &str,
        update_bytes: &[u8],
        origin: &str,
        timestamp: i64,
    ) -> Result<(bool, bool)> {
        self.persist_document_update_with_change(
            batch_id,
            SyncEntry {
                doc_id: doc_id.into(),
                schema_version: 1,
                update_bytes: update_bytes.to_vec(),
            },
            origin,
            timestamp,
            true,
        )
    }

    fn persist_document_update(
        &self,
        batch_id: &str,
        entry: SyncEntry,
        origin: &str,
        timestamp: i64,
        auto_revision: bool,
    ) -> Result<bool> {
        self.persist_document_update_with_change(batch_id, entry, origin, timestamp, auto_revision)
            .map(|(_, created)| created)
    }

    fn persist_document_update_with_change(
        &self,
        batch_id: &str,
        entry: SyncEntry,
        origin: &str,
        timestamp: i64,
        auto_revision: bool,
    ) -> Result<(bool, bool)> {
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        let changed = self.apply_entry_tx(
            &tx,
            batch_id,
            &entry,
            origin,
            timestamp,
            true,
            &BulkDeletePolicy::default(),
        )?;
        let mut created = false;
        if auto_revision && changed && origin == "local" && entry.doc_id != WORKSPACE_DOC_ID {
            created = self.maybe_create_auto_revision_tx(&tx, &entry.doc_id, timestamp)?;
        }
        tx.commit().map_err(map_sqlite)?;
        Ok((changed, created))
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_entry_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        batch_id: &str,
        entry: &SyncEntry,
        origin: &str,
        timestamp: i64,
        protect_deletes: bool,
        policy: &BulkDeletePolicy,
    ) -> Result<bool> {
        let doc_id = entry.doc_id.as_str();
        validate_id(doc_id)?;
        validate_id(batch_id)?;
        let local = matches!(origin, "local" | "import" | "restore");
        if !local && !matches!(origin, "vps" | "koofr") {
            return Err(CoreError::InvalidInput(String::from(
                "invalid update origin",
            )));
        }
        if !local && doc_id != WORKSPACE_DOC_ID {
            ensure_page_tx(tx, doc_id, entry.schema_version, timestamp)?;
        }
        let (old_snapshot, stored_schema) = tx
            .query_row(
                "SELECT snapshot,schema_version FROM docs WHERE doc_id=?1",
                params![doc_id],
                |row| Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, u32>(1)?)),
            )
            .optional()
            .map_err(map_sqlite)?
            .ok_or(CoreError::NotFound)?;
        let schema = stored_schema.max(entry.schema_version);
        if local && schema > self.max_write_schema()? {
            return Err(CoreError::InvalidInput(String::from(
                "document schema is newer than this client",
            )));
        }
        if tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM doc_updates WHERE doc_id=?1 AND batch_id=?2)",
                params![doc_id, batch_id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(map_sqlite)?
        {
            return Ok(false);
        }

        let current = LoroDoc::from_snapshot(&old_snapshot).map_err(map_loro)?;
        let before = current.oplog_vv();
        let before_frontiers = current.state_frontiers();
        let workspace = doc_id == WORKSPACE_DOC_ID;
        let previous_chars = if workspace {
            0
        } else {
            extract_primary_text(&current).chars().count()
        };
        let pending = {
            let mut stmt = tx
                .prepare("SELECT bytes FROM doc_updates WHERE doc_id=?1 AND pending=1 ORDER BY id")
                .map_err(map_sqlite)?;
            let rows = stmt
                .query_map(params![doc_id], |row| row.get::<_, Vec<u8>>(0))
                .map_err(map_sqlite)?;
            rows.collect::<std::result::Result<Vec<_>, _>>()
                .map_err(map_sqlite)?
        };
        for bytes in &pending {
            current.import(bytes).map_err(map_loro)?;
        }
        current
            .import_with(&entry.update_bytes, origin)
            .map_err(map_loro)?;
        let has_pending = current
            .import_batch_detailed(&[])
            .map_err(map_loro)?
            .status
            .pending
            .is_some();
        if !has_pending && !pending.is_empty() {
            tx.execute(
                "UPDATE doc_updates SET pending=0 WHERE doc_id=?1 AND pending=1",
                params![doc_id],
            )
            .map_err(map_sqlite)?;
        }
        let changed = current.oplog_vv() != before;
        if protect_deletes && workspace && changed {
            self.guard_page_deletions_tx(tx, &current, timestamp, policy)?;
        }
        if protect_deletes && !workspace && changed {
            self.guard_document_deletion_tx(
                tx,
                doc_id,
                &current,
                &before_frontiers,
                previous_chars,
                timestamp,
                policy,
            )?;
        }
        let snapshot = current.export(ExportMode::Snapshot).map_err(map_loro)?;
        let vv = serde_json::to_vec(&current.oplog_vv()).map_err(map_json)?;
        tx.execute(
            "UPDATE docs SET snapshot=?1,snapshot_vv=?2,schema_version=?3,updated_at=?4 WHERE doc_id=?5",
            params![snapshot, vv, schema, timestamp, doc_id],
        ).map_err(map_sqlite)?;

        let refs = if local && !workspace {
            crate::export::document_asset_hashes(&current)
        } else {
            Vec::new()
        };
        tx.execute(
            "INSERT INTO doc_updates(doc_id,batch_id,bytes,origin,created_at,schema_version,blob_refs,pending)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
            params![doc_id,batch_id,entry.update_bytes,origin,timestamp,schema,serde_json::to_string(&refs).map_err(map_json)?,has_pending],
        ).map_err(map_sqlite)?;
        if local {
            enqueue_tx(tx, batch_id)?;
        }
        if changed {
            if workspace {
                self.repair_workspace_projection(tx, &current, timestamp)?;
            } else {
                self.refresh_page_index_tx(tx, doc_id, timestamp)?;
                self.set_workspace_edited_after_delete_tx(tx, doc_id, local)?;
                let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
                let tree = workspace.get_tree("pages");
                if let Some(node) = self.find_node_by_doc_id(&tree, doc_id)? {
                    let meta = tree.get_meta(node).map_err(map_loro)?;
                    let edited = edited_after_delete(tx, &meta, doc_id)?;
                    tx.execute(
                        "UPDATE page_index SET edited_after_delete=?1 WHERE doc_id=?2",
                        params![edited, doc_id],
                    )
                    .map_err(map_sqlite)?;
                }
            }
        }
        Ok(changed)
    }

    fn max_write_schema(&self) -> Result<u32> {
        let value = self
            .conn
            .query_row(
                "SELECT CAST(value AS INTEGER) FROM meta WHERE key='max_supported_schema_version'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(map_sqlite)?;
        Ok(value.unwrap_or(crate::schema_gen::SCHEMA_VERSION))
    }

    fn check_page_write_schema(&self, doc_id: &str) -> Result<()> {
        if self
            .load_document_state_with_max_schema(doc_id, self.max_write_schema()?)?
            .read_only
        {
            return Err(CoreError::InvalidInput(String::from(
                "document schema is newer than this client",
            )));
        }
        Ok(())
    }

    pub fn merge_workspace_update(&self, update_bytes: &[u8]) -> Result<()> {
        self.apply_document_update(
            WORKSPACE_DOC_ID,
            &Ulid::new().to_string(),
            update_bytes,
            "vps",
        )
    }

    pub(crate) fn set_sync_meta(&self, key: &str, value: &str) -> Result<()> {
        if key.is_empty() || key.contains('\0') {
            return Err(CoreError::InvalidInput(String::from(
                "invalid sync metadata key",
            )));
        }
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        tx.execute(
            "INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![key, value.as_bytes()],
        )
        .map_err(map_sqlite)?;
        tx.commit().map_err(map_sqlite)
    }

    pub(crate) fn pending_outbox(&self, channel: SyncChannel) -> Result<Vec<String>> {
        let mut statement = self
            .conn
            .prepare("SELECT batch_id FROM outbox WHERE channel=?1 AND acked_at IS NULL ORDER BY batch_id")
            .map_err(map_sqlite)?;
        let rows = statement
            .query_map(params![channel.as_str()], |row| row.get::<_, String>(0))
            .map_err(map_sqlite)?;
        let mut result = Vec::new();
        for row in rows {
            result.push(row.map_err(map_sqlite)?);
        }
        Ok(result)
    }

    pub(crate) fn sync_batch(&self, batch_id: &str) -> Result<SyncBatch> {
        let device_id = self
            .conn
            .query_row(
                "SELECT CAST(value AS TEXT) FROM meta WHERE key='device_id'",
                [],
                |row| row.get::<_, String>(0),
            )
            .map_err(map_sqlite)?;
        let mut statement = self
            .conn
            .prepare(
                "SELECT doc_id,bytes,schema_version,blob_refs FROM doc_updates WHERE batch_id=?1
             AND origin IN ('local','import','restore') ORDER BY id",
            )
            .map_err(map_sqlite)?;
        let rows = statement
            .query_map(params![batch_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Vec<u8>>(1)?,
                    row.get::<_, u32>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(map_sqlite)?;
        let mut entries = Vec::new();
        let mut blob_refs = BTreeSet::new();
        for row in rows {
            let (doc_id, update_bytes, schema_version, refs) = row.map_err(map_sqlite)?;
            blob_refs.extend(serde_json::from_str::<Vec<String>>(&refs).map_err(map_json)?);
            entries.push(SyncEntry {
                doc_id,
                schema_version,
                update_bytes,
            });
        }
        if entries.is_empty() {
            return Err(CoreError::NotFound);
        }
        Ok(SyncBatch {
            batch_id: String::from(batch_id),
            device_id,
            entries,
            blob_refs: blob_refs.into_iter().collect(),
        })
    }

    pub(crate) fn ack_outbox(
        &self,
        batch_id: &str,
        channel: SyncChannel,
        ack_ref: &str,
        at: i64,
    ) -> Result<()> {
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        tx.execute(
            "UPDATE outbox SET acked_at=?1,ack_ref=?2 WHERE batch_id=?3 AND channel=?4",
            params![at, ack_ref, batch_id, channel.as_str()],
        )
        .map_err(map_sqlite)?;
        tx.commit().map_err(map_sqlite)
    }

    pub(crate) fn sync_cursors(&self, channel: SyncChannel) -> Result<BTreeMap<String, String>> {
        let mut statement = self
            .conn
            .prepare("SELECT peer,cursor FROM sync_cursors WHERE channel=?1")
            .map_err(map_sqlite)?;
        let rows = statement
            .query_map(params![channel.as_str()], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(map_sqlite)?;
        let mut result = BTreeMap::new();
        for row in rows {
            let (peer, cursor) = row.map_err(map_sqlite)?;
            result.insert(peer, cursor);
        }
        Ok(result)
    }

    pub(crate) fn advance_sync_cursor(
        &self,
        channel: SyncChannel,
        peer: &str,
        cursor: &str,
    ) -> Result<()> {
        if peer.is_empty() || cursor.contains('\0') {
            return Err(CoreError::InvalidInput(String::from("invalid sync cursor")));
        }
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        let old = tx
            .query_row(
                "SELECT cursor FROM sync_cursors WHERE channel=?1 AND peer=?2",
                params![channel.as_str(), peer],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(map_sqlite)?;
        let should_update = match old.as_deref() {
            None => true,
            Some(previous) => match (previous.parse::<u64>(), cursor.parse::<u64>()) {
                (Ok(previous), Ok(next)) => previous < next,
                _ => true,
            },
        };
        if should_update {
            tx.execute(
                "INSERT INTO sync_cursors(channel,peer,cursor) VALUES(?1,?2,?3)
                 ON CONFLICT(channel,peer) DO UPDATE SET cursor=excluded.cursor",
                params![channel.as_str(), peer, cursor],
            )
            .map_err(map_sqlite)?;
        }
        tx.commit().map_err(map_sqlite)
    }

    pub(crate) fn apply_remote_batch(
        &self,
        batch: &SyncBatch,
        channel: SyncChannel,
        timestamp: i64,
        policy: &BulkDeletePolicy,
    ) -> Result<bool> {
        validate_id(&batch.batch_id)?;
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        let inserted = tx
            .execute(
                "INSERT OR IGNORE INTO applied_sync_batches(batch_id) VALUES(?1)",
                params![batch.batch_id],
            )
            .map_err(map_sqlite)?;
        if inserted == 0 {
            return Ok(false);
        }
        let mut docs = HashSet::new();
        for entry in &batch.entries {
            if !docs.insert(&entry.doc_id) {
                return Err(CoreError::InvalidInput(String::from(
                    "duplicate document in sync batch",
                )));
            }
            self.apply_entry_tx(
                &tx,
                &batch.batch_id,
                entry,
                channel.as_str(),
                timestamp,
                true,
                policy,
            )?;
        }
        tx.commit().map_err(map_sqlite)?;
        Ok(true)
    }

    pub fn create_revision(&self, doc_id: &str, reason: &str) -> Result<String> {
        validate_id(doc_id)?;
        validate_text(reason)?;
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        let revision = self.create_revision_tx(&tx, doc_id, reason, now_ms())?;
        tx.commit().map_err(map_sqlite)?;
        Ok(revision)
    }

    fn maybe_create_auto_revision_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        doc_id: &str,
        timestamp: i64,
    ) -> Result<bool> {
        let latest_auto = tx
            .query_row(
                "SELECT created_at FROM revisions WHERE doc_id=?1 AND reason='auto'
                 ORDER BY created_at DESC LIMIT 1",
                params![doc_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(map_sqlite)?;
        if latest_auto.is_none_or(|created_at| {
            timestamp.saturating_sub(created_at) >= AUTO_REVISION_MIN_INTERVAL_MS
        }) {
            self.create_revision_tx(tx, doc_id, "auto", timestamp)?;
            return Ok(true);
        }
        Ok(false)
    }

    fn create_revision_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        doc_id: &str,
        reason: &str,
        timestamp: i64,
    ) -> Result<String> {
        let snapshot: Vec<u8> = tx
            .query_row(
                "SELECT snapshot FROM docs WHERE doc_id=?1",
                params![doc_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(map_sqlite)?
            .ok_or(CoreError::NotFound)?;
        let doc = LoroDoc::from_snapshot(&snapshot).map_err(map_loro)?;
        let frontiers = serde_json::to_vec(&doc.state_frontiers().iter().collect::<Vec<_>>())
            .map_err(map_json)?;
        let title = tx
            .query_row(
                "SELECT title FROM page_index WHERE doc_id=?1",
                params![doc_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(map_sqlite)?
            .unwrap_or_else(|| doc_id.to_owned());
        let revision = Ulid::new().to_string();
        tx.execute(
            "INSERT INTO revisions(rev_id,doc_id,reason,frontiers,snapshot,title,created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![revision, doc_id, reason, frontiers, snapshot, title, timestamp],
        )
        .map_err(map_sqlite)?;
        Ok(revision)
    }

    pub fn list_revisions(&self, doc_id: &str) -> Result<Vec<RevisionRecord>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT rev_id,doc_id,reason,frontiers,snapshot,title,created_at
                 FROM revisions WHERE doc_id=?1 ORDER BY created_at DESC, rev_id DESC LIMIT 200",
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

    pub fn list_bulk_delete_alerts(&self) -> Result<Vec<BulkDeleteAlert>> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT alert_id,kind,affected_doc_ids,revision_ids,deleted_pages,chars_removed,created_at,dismissed
                 FROM bulk_delete_alerts ORDER BY created_at DESC, alert_id DESC",
            )
            .map_err(map_sqlite)?;
        let rows = statement
            .query_map([], |row| {
                let affected: String = row.get(2)?;
                let revisions: String = row.get(3)?;
                Ok(BulkDeleteAlert {
                    alert_id: row.get(0)?,
                    kind: row.get(1)?,
                    affected_doc_ids: serde_json::from_str(&affected).unwrap_or_default(),
                    revision_ids: serde_json::from_str(&revisions).unwrap_or_default(),
                    deleted_pages: row.get::<_, i64>(4)?.try_into().unwrap_or(0),
                    chars_removed: row.get::<_, i64>(5)?.try_into().unwrap_or(0),
                    created_at: row.get(6)?,
                    dismissed: row.get::<_, i64>(7)? != 0,
                })
            })
            .map_err(map_sqlite)?;
        let mut result = Vec::new();
        for row in rows {
            result.push(row.map_err(map_sqlite)?);
        }
        Ok(result)
    }

    pub fn dismiss_bulk_delete_alert(&self, alert_id: &str) -> Result<()> {
        validate_id(alert_id)?;
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        tx.execute(
            "UPDATE bulk_delete_alerts SET dismissed=1 WHERE alert_id=?1",
            params![alert_id],
        )
        .map_err(map_sqlite)?;
        if tx.changes() == 0 {
            return Err(CoreError::NotFound);
        }
        tx.commit().map_err(map_sqlite)
    }

    pub fn undo_bulk_delete_alert(&self, alert_id: &str) -> Result<()> {
        validate_id(alert_id)?;
        let alert = self
            .list_bulk_delete_alerts()?
            .into_iter()
            .find(|value| value.alert_id == alert_id)
            .ok_or(CoreError::NotFound)?;
        if alert.dismissed {
            return Ok(());
        }
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        if alert.kind == "pages_per_minute" {
            let workspace = self.load_loro(WORKSPACE_DOC_ID)?;
            let before = workspace.oplog_vv();
            let tree = workspace.get_tree("pages");
            for doc_id in &alert.affected_doc_ids {
                self.check_page_write_schema(doc_id)?;
                let node = self
                    .find_node_by_doc_id(&tree, doc_id)?
                    .ok_or(CoreError::NotFound)?;
                let meta = tree.get_meta(node).map_err(map_loro)?;
                insert_meta(&meta, "deleted_at", 0_i64)?;
                insert_meta(&meta, "edited_after_delete", false)?;
            }
            workspace.commit();
            self.persist_workspace_tx(&tx, &workspace, &before, "restore")?;
        } else {
            for (doc_id, revision_id) in alert.affected_doc_ids.iter().zip(&alert.revision_ids) {
                self.restore_revision_tx(&tx, doc_id, revision_id, false)?;
            }
        }
        tx.execute(
            "UPDATE bulk_delete_alerts SET dismissed=1 WHERE alert_id=?1",
            params![alert_id],
        )
        .map_err(map_sqlite)?;
        tx.commit().map_err(map_sqlite)
    }

    #[allow(clippy::too_many_arguments)]
    fn guard_document_deletion_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        doc_id: &str,
        current: &LoroDoc,
        before: &loro::Frontiers,
        previous_chars: usize,
        timestamp: i64,
        policy: &BulkDeletePolicy,
    ) -> Result<()> {
        if previous_chars < policy.min_doc_delete_chars {
            return Ok(());
        }
        let net_removed =
            previous_chars.saturating_sub(extract_primary_text(current).chars().count());
        let diff = current
            .diff(before, &current.state_frontiers())
            .map_err(map_loro)?;
        let text_deleted = diff
            .iter()
            .filter_map(|(_, change)| match change {
                loro::event::Diff::Text(delta) => Some(delta),
                _ => None,
            })
            .flatten()
            .filter_map(|delta| match delta {
                loro::TextDelta::Delete { delete } => Some(*delete),
                _ => None,
            })
            .fold(0_usize, usize::saturating_add);
        let removed = net_removed.max(text_deleted.min(previous_chars));
        if removed >= policy.min_doc_delete_chars
            && removed.saturating_mul(100)
                >= previous_chars.saturating_mul(usize::from(policy.min_doc_delete_ratio_percent))
        {
            let revision = self.create_revision_tx(tx, doc_id, "pre_bulk_delete", timestamp)?;
            insert_bulk_delete_alert_tx(
                tx,
                "document_ratio",
                &[doc_id.into()],
                &[revision],
                removed,
                timestamp,
            )?;
        }
        Ok(())
    }

    fn guard_page_deletions_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        workspace: &LoroDoc,
        timestamp: i64,
        policy: &BulkDeletePolicy,
    ) -> Result<()> {
        let tree = workspace.get_tree("pages");
        let mut deleted = HashSet::new();
        let mut changed = false;
        for node in tree.get_nodes(false) {
            let meta = tree.get_meta(node.id).map_err(map_loro)?;
            if map_i64(&meta, "deleted_at").unwrap_or(0) <= 0 {
                continue;
            }
            let Some(doc_id) = map_string(&meta, "doc_id") else {
                continue;
            };
            let old = tx
                .query_row(
                    "SELECT deleted_at FROM page_index WHERE doc_id=?1",
                    params![doc_id],
                    |row| row.get::<_, Option<i64>>(0),
                )
                .optional()
                .map_err(map_sqlite)?
                .flatten();
            if old.is_none() {
                tx.execute(
                    "INSERT INTO recent_page_deletions(doc_id,observed_at) VALUES(?1,?2)
                     ON CONFLICT(doc_id) DO UPDATE SET observed_at=excluded.observed_at",
                    params![doc_id, timestamp],
                )
                .map_err(map_sqlite)?;
                changed = true;
            }
            deleted.insert(doc_id);
        }
        if !changed {
            return Ok(());
        }
        let mut statement = tx.prepare(
            "SELECT doc_id FROM recent_page_deletions WHERE observed_at BETWEEN ?1 AND ?2 ORDER BY doc_id",
        ).map_err(map_sqlite)?;
        let rows = statement
            .query_map(
                params![timestamp.saturating_sub(59_999), timestamp],
                |row| row.get::<_, String>(0),
            )
            .map_err(map_sqlite)?;
        let mut affected = Vec::new();
        for row in rows {
            let id = row.map_err(map_sqlite)?;
            if deleted.contains(&id) {
                affected.push(id);
            }
        }
        if affected.len() >= policy.max_pages_per_minute {
            let revision =
                self.create_revision_tx(tx, WORKSPACE_DOC_ID, "pre_bulk_delete", timestamp)?;
            insert_bulk_delete_alert_tx(
                tx,
                "pages_per_minute",
                &affected,
                &[revision],
                0,
                timestamp,
            )?;
        }
        Ok(())
    }

    pub fn prune_revisions(&self, doc_id: &str, now_ms: i64) -> Result<usize> {
        // 只读取判定所需的列：快照 BLOB 与 title/frontiers 在保存热路径上无需载入。
        let mut stmt = self
            .conn
            .prepare(
                "SELECT rev_id,reason,created_at
                 FROM revisions WHERE doc_id=?1 ORDER BY created_at DESC, rev_id DESC",
            )
            .map_err(map_sqlite)?;
        let rows = stmt
            .query_map(params![doc_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .map_err(map_sqlite)?;
        let mut revisions = Vec::new();
        for row in rows {
            revisions.push(row.map_err(map_sqlite)?);
        }
        let mut hourly = HashSet::new();
        let mut daily = HashSet::new();
        let mut remove = Vec::new();
        for (rev_id, reason, created_at) in revisions {
            if reason == "manual" || reason.starts_with("pre_") {
                continue;
            }
            let age = now_ms.saturating_sub(created_at);
            if age <= 48 * 3_600_000 {
                let bucket = created_at / 3_600_000;
                if !hourly.insert(bucket) {
                    remove.push(rev_id);
                }
            } else if age <= 90 * 86_400_000 {
                let bucket = created_at / 86_400_000;
                if !daily.insert(bucket) {
                    remove.push(rev_id);
                }
            } else {
                remove.push(rev_id);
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
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        let batch = self.restore_revision_tx(&tx, doc_id, rev_id, true)?;
        tx.commit().map_err(map_sqlite)?;
        Ok(batch)
    }

    fn restore_revision_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        doc_id: &str,
        rev_id: &str,
        protect_deletes: bool,
    ) -> Result<String> {
        self.check_page_write_schema(doc_id)?;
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
        self.create_revision_tx(tx, doc_id, "pre_restore", now_ms())?;
        current.commit();
        let update = current
            .export(ExportMode::updates(&before_vv))
            .map_err(map_loro)?;
        let batch_id = Ulid::new().to_string();
        self.apply_entry_tx(
            tx,
            &batch_id,
            &SyncEntry {
                doc_id: doc_id.into(),
                schema_version: 1,
                update_bytes: update,
            },
            "restore",
            now_ms(),
            protect_deletes,
            &BulkDeletePolicy::default(),
        )?;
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
        let tx = self.conn.unchecked_transaction().map_err(map_sqlite)?;
        self.persist_workspace_tx(&tx, workspace, before_vv, origin)?;
        tx.commit().map_err(map_sqlite)
    }

    fn persist_workspace_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        workspace: &LoroDoc,
        before_vv: &VersionVector,
        origin: &str,
    ) -> Result<()> {
        let snapshot = workspace.export(ExportMode::Snapshot).map_err(map_loro)?;
        let vv = serde_json::to_vec(&workspace.oplog_vv()).map_err(map_json)?;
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
        self.rebuild_page_indexes_tx(tx, workspace)
    }

    fn update_workspace_meta<F>(&self, doc_id: &str, update: F) -> Result<()>
    where
        F: FnOnce(&loro::LoroMap) -> Result<()>,
    {
        self.check_page_write_schema(doc_id)?;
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
            doc_id: doc_id.clone(),
            parent_id: parent_doc_id(tree, parent),
            title: map_string(&meta, "title").unwrap_or_default(),
            icon: map_string(&meta, "icon").filter(|value| !value.is_empty()),
            pinned: map_bool(&meta, "pinned").unwrap_or(false),
            deleted_at: page_deleted_at(&meta),
            edited_after_delete: edited_after_delete(&self.conn, &meta, &doc_id)?,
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
                let changed = tx.execute(
                    "INSERT INTO page_index(doc_id,node_id,parent_id,title,icon,pinned,deleted_at,edited_after_delete,updated_at)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)
                     ON CONFLICT(doc_id) DO UPDATE SET
                       node_id=excluded.node_id,
                       parent_id=excluded.parent_id,
                       title=excluded.title,
                       icon=excluded.icon,
                       pinned=excluded.pinned,
                       deleted_at=excluded.deleted_at,
                       edited_after_delete=excluded.edited_after_delete,
                       updated_at=excluded.updated_at
                     WHERE page_index.parent_id IS NOT excluded.parent_id
                        OR page_index.title IS NOT excluded.title
                        OR page_index.icon IS NOT excluded.icon
                        OR page_index.pinned IS NOT excluded.pinned
                        OR page_index.deleted_at IS NOT excluded.deleted_at
                        OR page_index.edited_after_delete IS NOT excluded.edited_after_delete
                        OR page_index.node_id IS NOT excluded.node_id",
                    params![
                        entry.doc_id,
                        entry.node_id,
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
                if changed != 0 {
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
            tx.execute("DELETE FROM links WHERE src=?1", params![doc_id])
                .map_err(map_sqlite)?;
            tx.execute("DELETE FROM chunks WHERE doc_id=?1", params![doc_id])
                .map_err(map_sqlite)?;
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
            doc_id: doc_id.clone(),
            parent_id: parent_doc_id(tree, parent),
            title: map_string(&meta, "title").unwrap_or_default(),
            icon: map_string(&meta, "icon").filter(|value| !value.is_empty()),
            pinned: map_bool(&meta, "pinned").unwrap_or(false),
            deleted_at: page_deleted_at(&meta),
            edited_after_delete: edited_after_delete(tx, &meta, &doc_id)?,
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
        local: bool,
    ) -> Result<()> {
        if !local {
            return Ok(());
        }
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
            if map_i64(&meta, "deleted_at").unwrap_or(0) <= 0
                || map_bool(&meta, "edited_after_delete").unwrap_or(false)
                || map_string(&meta, "delete_vv").is_some()
            {
                return Ok(());
            }
            tx.execute(
                "UPDATE page_index SET edited_after_delete=1 WHERE doc_id=?1",
                params![doc_id],
            )
            .map_err(map_sqlite)?;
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

    fn repair_workspace_projection(
        &self,
        tx: &rusqlite::Transaction<'_>,
        workspace: &LoroDoc,
        timestamp: i64,
    ) -> Result<()> {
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
        workspace.commit();
        let snapshot = workspace.export(ExportMode::Snapshot).map_err(map_loro)?;
        let version_vector = serde_json::to_vec(&workspace.oplog_vv()).map_err(map_json)?;
        tx.execute(
            "UPDATE docs SET snapshot=?1,snapshot_vv=?2 WHERE doc_id='workspace'",
            params![snapshot, version_vector],
        )
        .map_err(map_sqlite)?;
        let mut new_index_ids = Vec::new();
        for node in tree.get_nodes(false) {
            let meta = tree.get_meta(node.id).map_err(map_loro)?;
            if let Some(doc_id) = map_string(&meta, "doc_id") {
                let indexed = tx
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM page_index WHERE doc_id=?1)",
                        params![doc_id],
                        |row| row.get::<_, bool>(0),
                    )
                    .map_err(map_sqlite)?;
                if !indexed {
                    ensure_page_tx(tx, &doc_id, 1, timestamp)?;
                    new_index_ids.push(doc_id);
                }
            }
        }
        self.rebuild_page_indexes_tx(tx, workspace)?;
        for doc_id in new_index_ids {
            self.refresh_page_index_tx(tx, &doc_id, timestamp)?;
        }
        Ok(())
    }
}

fn edited_after_delete(conn: &Connection, meta: &loro::LoroMap, doc_id: &str) -> Result<bool> {
    if map_i64(meta, "deleted_at").unwrap_or(0) <= 0 {
        return Ok(false);
    }
    let Some(deleted_version) = map_string(meta, "delete_vv") else {
        return Ok(map_bool(meta, "edited_after_delete").unwrap_or(false));
    };
    let deleted_version: VersionVector =
        serde_json::from_str(&deleted_version).map_err(map_json)?;
    let vv: Option<Vec<u8>> = conn
        .query_row(
            "SELECT snapshot_vv FROM docs WHERE doc_id=?1",
            params![doc_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(map_sqlite)?;
    let Some(vv) = vv.filter(|value| !value.is_empty()) else {
        return Ok(false);
    };
    let vv: VersionVector = serde_json::from_slice(&vv).map_err(map_json)?;
    Ok(vv
        .iter()
        .any(|(peer, counter)| deleted_version.get(peer).is_none_or(|old| old < counter)))
}

fn insert_bulk_delete_alert_tx(
    tx: &rusqlite::Transaction<'_>,
    kind: &str,
    doc_ids: &[String],
    revisions: &[String],
    removed: usize,
    timestamp: i64,
) -> Result<()> {
    let pages = if kind == "pages_per_minute" {
        doc_ids.len()
    } else {
        0
    };
    tx.execute(
        "INSERT INTO bulk_delete_alerts(alert_id,kind,affected_doc_ids,revision_ids,deleted_pages,chars_removed,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![Ulid::new().to_string(),kind,serde_json::to_string(doc_ids).map_err(map_json)?,
            serde_json::to_string(revisions).map_err(map_json)?,i64::try_from(pages).unwrap_or(i64::MAX),i64::try_from(removed).unwrap_or(i64::MAX),timestamp],
    ).map_err(map_sqlite)?;
    Ok(())
}

fn ensure_page_tx(
    tx: &rusqlite::Transaction<'_>,
    doc_id: &str,
    schema: u32,
    timestamp: i64,
) -> Result<()> {
    validate_id(doc_id)?;
    if tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM docs WHERE doc_id=?1)",
            params![doc_id],
            |row| row.get::<_, bool>(0),
        )
        .map_err(map_sqlite)?
    {
        return Ok(());
    }
    let doc = LoroDoc::new();
    let snapshot = doc.export(ExportMode::Snapshot).map_err(map_loro)?;
    let vv = serde_json::to_vec(&doc.oplog_vv()).map_err(map_json)?;
    tx.execute(
        "INSERT INTO docs(doc_id,kind,snapshot,snapshot_vv,schema_version,updated_at)
         VALUES(?1,'page',?2,?3,?4,?5)",
        params![doc_id, snapshot, vv, schema, timestamp],
    )
    .map_err(map_sqlite)?;
    Ok(())
}

fn enqueue_tx(tx: &rusqlite::Transaction<'_>, batch_id: &str) -> Result<()> {
    tx.execute(
        "INSERT OR IGNORE INTO outbox(batch_id,channel) VALUES(?1,'vps'),(?1,'koofr')",
        params![batch_id],
    )
    .map_err(map_sqlite)?;
    Ok(())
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
         CREATE TABLE IF NOT EXISTS applied_sync_batches (batch_id TEXT PRIMARY KEY);
         CREATE TABLE IF NOT EXISTS sync_cursors (
           channel TEXT NOT NULL,
           peer TEXT NOT NULL,
           cursor TEXT NOT NULL,
           PRIMARY KEY (channel, peer)
         );
         CREATE TABLE IF NOT EXISTS page_index (
           doc_id TEXT PRIMARY KEY,
           node_id TEXT NOT NULL DEFAULT '',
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
         CREATE TABLE IF NOT EXISTS recent_page_deletions (
           doc_id TEXT PRIMARY KEY,
           observed_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS bulk_delete_alerts (
           alert_id TEXT PRIMARY KEY,
           kind TEXT NOT NULL,
           affected_doc_ids TEXT NOT NULL,
           revision_ids TEXT NOT NULL,
           deleted_pages INTEGER NOT NULL,
           chars_removed INTEGER NOT NULL,
           created_at INTEGER NOT NULL,
           dismissed INTEGER NOT NULL DEFAULT 0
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
         CREATE INDEX IF NOT EXISTS idx_revisions_doc_created ON revisions(doc_id, created_at);
         CREATE INDEX IF NOT EXISTS idx_links_dst ON links(dst);
         CREATE INDEX IF NOT EXISTS idx_chunks_doc_id ON chunks(doc_id);",
    )
    .map_err(map_sqlite)
}

fn backfill_local_asset_refs(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    let mut stmt = tx
        .prepare(
            "SELECT docs.doc_id,docs.snapshot,docs.schema_version FROM docs WHERE docs.kind='page'
         AND EXISTS (SELECT 1 FROM doc_updates
             JOIN outbox USING (batch_id)
             WHERE doc_updates.doc_id=docs.doc_id AND outbox.acked_at IS NULL
               AND doc_updates.origin IN ('local','import','restore'))",
        )
        .map_err(map_sqlite)?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Vec<u8>>(1)?,
                row.get::<_, u32>(2)?,
            ))
        })
        .map_err(map_sqlite)?;
    for row in rows {
        let (id, snapshot, schema) = row.map_err(map_sqlite)?;
        let doc = LoroDoc::from_snapshot(&snapshot).map_err(map_loro)?;
        let refs = crate::export::document_asset_hashes(&doc);
        tx.execute(
            "UPDATE doc_updates SET blob_refs=?2,schema_version=?3 WHERE doc_id=?1
             AND origin IN ('local','import','restore') AND batch_id IN (
                 SELECT batch_id FROM outbox GROUP BY batch_id HAVING COUNT(acked_at)=0
             )",
            params![id, serde_json::to_string(&refs).map_err(map_json)?, schema],
        )
        .map_err(map_sqlite)?;
    }
    Ok(())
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
        "INSERT INTO page_index(doc_id,node_id,parent_id,title,icon,pinned,deleted_at,edited_after_delete,plain_text,content_hash,opened_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,'',?9,NULL,?10)
         ON CONFLICT(doc_id) DO UPDATE SET
           node_id=excluded.node_id,
           parent_id=excluded.parent_id,
           title=excluded.title,
           icon=excluded.icon,
           pinned=excluded.pinned,
           deleted_at=excluded.deleted_at,
           edited_after_delete=excluded.edited_after_delete,
           updated_at=excluded.updated_at",
        params![
            doc_id,
            node.to_string(),
            parent_doc_id(&tree, tree.parent(node)),
            map_string(&meta, "title").unwrap_or_default(),
            map_string(&meta, "icon").filter(|value| !value.is_empty()),
            bool_int(map_bool(&meta, "pinned").unwrap_or(false)),
            page_deleted_at(&meta),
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

fn page_deleted_at(meta: &loro::LoroMap) -> Option<i64> {
    map_i64(meta, "deleted_at").filter(|value| *value > 0)
}

fn nearest_live_parent(
    tree: &loro::LoroTree,
    mut parent: Option<TreeID>,
) -> Result<Option<TreeID>> {
    while let Some(node) = parent {
        let meta = tree.get_meta(node).map_err(map_loro)?;
        if page_deleted_at(&meta).is_none() {
            return Ok(Some(node));
        }
        parent = tree.parent(node).and_then(parent_to_node);
    }
    Ok(None)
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
                let before_frontiers = document.state_frontiers();
                let previous_chars = if page.existing {
                    extract_primary_text(&document).chars().count()
                } else {
                    0
                };
                crate::projection::replace_document_ast(&document, ast)?;
                self.guard_document_deletion_tx(
                    tx,
                    &page.id,
                    &document,
                    &before_frontiers,
                    previous_chars,
                    timestamp,
                    &BulkDeletePolicy::default(),
                )?;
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
    let refs = if id == WORKSPACE_DOC_ID {
        Vec::new()
    } else {
        crate::export::document_asset_hashes(doc)
    };
    tx.execute(
        "INSERT INTO doc_updates(doc_id,batch_id,bytes,origin,created_at,schema_version,blob_refs)
         SELECT doc_id,?2,?3,'import',?4,schema_version,?5 FROM docs WHERE doc_id=?1",
        params![
            id,
            batch,
            update,
            timestamp,
            serde_json::to_string(&refs).map_err(map_json)?
        ],
    )
    .map_err(map_sqlite)?;
    tx.execute(
        "INSERT INTO outbox(batch_id,channel) VALUES(?1,'vps'),(?1,'koofr')",
        params![batch],
    )
    .map_err(map_sqlite)?;
    Ok(())
}

#[cfg(test)]
mod sync_cursor_tests {
    use super::*;

    #[test]
    fn numeric_cursor_advancement_is_monotonic_and_opaque_values_keep_legacy_semantics() {
        let storage = match VaultStorage::open_in_memory() {
            Ok(storage) => storage,
            Err(_) => return,
        };
        if storage
            .advance_sync_cursor(SyncChannel::Koofr, "peer", "10")
            .is_err()
        {
            return;
        }
        assert!(storage
            .advance_sync_cursor(SyncChannel::Koofr, "peer", "9")
            .is_ok());
        let cursors = storage.sync_cursors(SyncChannel::Koofr);
        assert_eq!(
            cursors.ok().and_then(|values| values.get("peer").cloned()),
            Some(String::from("10"))
        );
        assert!(storage
            .advance_sync_cursor(SyncChannel::Koofr, "peer", "opaque")
            .is_ok());
        let cursors = storage.sync_cursors(SyncChannel::Koofr);
        assert_eq!(
            cursors.ok().and_then(|values| values.get("peer").cloned()),
            Some(String::from("opaque"))
        );
    }
}
