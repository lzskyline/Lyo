#![allow(clippy::expect_used)]

use loro::{ExportMode, LoroDoc};
use lyo_core::projection::{build_document_ast, extract_document_ast, DocumentNode};
use lyo_core::sync::{
    ChannelHealth, KoofrWebDavTransport, PullBatchesOutput, SyncChannel, SyncEngine, SyncTransport,
    WebDavClient,
};
use lyo_core::{BulkDeletePolicy, CoreError, VaultStorage};
use lyo_sync_proto::SyncBatch;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};

#[derive(Debug)]
struct MemoryTransport {
    channel: SyncChannel,
    healthy: bool,
    puts: Vec<String>,
    pushes: Vec<String>,
    pushed_batches: Vec<SyncBatch>,
    pulls: Vec<PulledFixture>,
}

#[derive(Debug)]
struct PulledFixture {
    peer: String,
    cursor: String,
    batch: SyncBatch,
}

impl MemoryTransport {
    fn new(channel: SyncChannel) -> Self {
        Self {
            channel,
            healthy: true,
            puts: Vec::new(),
            pushes: Vec::new(),
            pushed_batches: Vec::new(),
            pulls: Vec::new(),
        }
    }
}

impl SyncTransport for MemoryTransport {
    fn channel(&self) -> SyncChannel {
        self.channel
    }

    fn health(&mut self) -> lyo_core::Result<ChannelHealth> {
        Ok(ChannelHealth {
            healthy: self.healthy,
            read_only: false,
            min_client_version: None,
            detail: String::from("test"),
        })
    }

    fn put_blob(&mut self, sha256: &str, _bytes: &[u8]) -> lyo_core::Result<()> {
        self.puts.push(String::from(sha256));
        Ok(())
    }

    fn get_blob(&mut self, _sha256: &str) -> lyo_core::Result<Vec<u8>> {
        Err(CoreError::NotFound)
    }

    fn push_batch(&mut self, batch: &SyncBatch) -> lyo_core::Result<String> {
        assert!(batch
            .blob_refs
            .iter()
            .all(|ref_id| self.puts.contains(ref_id)));
        self.pushes.push(batch.batch_id.clone());
        self.pushed_batches.push(batch.clone());
        Ok(format!("ack-{}", self.pushes.len()))
    }

    fn pull_batches(
        &mut self,
        _cursors: &BTreeMap<String, String>,
    ) -> lyo_core::Result<PullBatchesOutput> {
        let batches = self
            .pulls
            .drain(..)
            .map(|fixture| lyo_core::sync::PulledBatch {
                peer: fixture.peer,
                cursor: fixture.cursor,
                batch: fixture.batch,
            })
            .collect();
        Ok(PullBatchesOutput {
            batches,
            next_cursors: BTreeMap::new(),
            read_only: false,
            min_client_version: None,
        })
    }
}

#[derive(Debug, Default)]
struct MemoryWebDav {
    files: HashMap<String, Vec<u8>>,
    dirs: Vec<String>,
    moves: Vec<(String, String)>,
    actor: Option<String>,
    unauthorized_writes: usize,
}

impl MemoryWebDav {
    fn check_actor(&mut self, path: &str) -> lyo_core::Result<()> {
        let Some(actor) = &self.actor else {
            return Ok(());
        };
        if let Some((_, suffix)) = path.split_once("/devices/") {
            if suffix.split('/').next() != Some(actor.as_str()) {
                self.unauthorized_writes = self.unauthorized_writes.saturating_add(1);
                return Err(CoreError::Integrity(String::from(
                    "cross-device WebDAV write",
                )));
            }
        }
        Ok(())
    }
}

impl WebDavClient for MemoryWebDav {
    fn list_dir(&mut self, dir: &str) -> lyo_core::Result<Vec<String>> {
        let prefix = format!("{}/", dir.trim_end_matches('/'));
        let mut names = Vec::new();
        for path in self.files.keys() {
            if let Some(rest) = path.strip_prefix(&prefix) {
                if let Some(name) = rest.split('/').next() {
                    if !name.is_empty() && !names.iter().any(|value| value == name) {
                        names.push(String::from(name));
                    }
                }
            }
        }
        Ok(names)
    }

    fn get_bytes(&mut self, path: &str) -> lyo_core::Result<Vec<u8>> {
        self.files.get(path).cloned().ok_or(CoreError::NotFound)
    }

    fn put_bytes(&mut self, path: &str, bytes: &[u8]) -> lyo_core::Result<()> {
        self.check_actor(path)?;
        self.files.insert(String::from(path), bytes.to_vec());
        Ok(())
    }

    fn move_path(&mut self, from: &str, to: &str) -> lyo_core::Result<()> {
        self.check_actor(from)?;
        self.check_actor(to)?;
        let bytes = self.files.remove(from).ok_or(CoreError::NotFound)?;
        self.files.insert(String::from(to), bytes);
        self.moves.push((String::from(from), String::from(to)));
        Ok(())
    }

    fn head_size(&mut self, path: &str) -> lyo_core::Result<u64> {
        self.files
            .get(path)
            .map(|bytes| u64::try_from(bytes.len()).unwrap_or(u64::MAX))
            .ok_or(CoreError::NotFound)
    }

    fn mkcol_all(&mut self, dir: &str) -> lyo_core::Result<()> {
        self.check_actor(dir)?;
        self.dirs.push(String::from(dir));
        Ok(())
    }
}

fn temp_blob_root() -> std::path::PathBuf {
    let path = std::env::temp_dir().join(format!("lyo-f012-{}", ulid::Ulid::new()));
    let _ = std::fs::create_dir_all(&path);
    path
}

// AC-012-01
#[test]
fn ac_012_01_dual_channel_blob_first_and_vps_fallback() {
    let storage = VaultStorage::open_in_memory();
    assert!(storage.is_ok());
    let storage = storage.ok();
    let Some(storage) = storage else {
        return;
    };
    let page = storage.create_page(None, "sync").expect("page");
    let blob_root = temp_blob_root();
    let blob = storage
        .put_blob(&blob_root, b"sync-blob", "text/plain", None, None)
        .expect("blob");
    let doc = LoroDoc::new();
    let root = doc.get_map("doc");
    root.insert("nodeName", "doc").expect("root");
    let children = root
        .insert_container("children", loro::LoroList::new())
        .expect("children");
    let image = children
        .push_container(loro::LoroMap::new())
        .expect("image");
    image.insert("nodeName", "image").expect("type");
    let attrs = image
        .insert_container("attributes", loro::LoroMap::new())
        .expect("attrs");
    attrs
        .insert("src", format!("cas:{}", blob.sha256))
        .expect("reference");
    let bytes = doc
        .export(ExportMode::all_updates())
        .expect("editor update");
    storage
        .apply_document_update(&page, "blob-reference", &bytes, "local")
        .expect("attachment update");
    let mut vps = MemoryTransport::new(SyncChannel::Vps);
    let mut koofr = MemoryTransport::new(SyncChannel::Koofr);
    let first =
        SyncEngine::new().sync_once(&storage, &blob_root, Some(&mut vps), Some(&mut koofr), 100);
    assert!(first.is_ok());
    assert!(!vps.puts.is_empty());
    assert!(!vps.pushes.is_empty());
    let mut offline_vps = MemoryTransport::new(SyncChannel::Vps);
    offline_vps.healthy = false;
    let mut recovery_koofr = MemoryTransport::new(SyncChannel::Koofr);
    let second = SyncEngine::new().sync_once(
        &storage,
        &blob_root,
        Some(&mut offline_vps),
        Some(&mut recovery_koofr),
        200,
    );
    assert!(second.is_ok());
    let status = storage.vault_status();
    assert!(status.is_ok());
    if let Ok(status) = status {
        assert!(!status.vps_healthy);
        assert!(status.koofr_healthy);
    }
}

// AC-012-02
#[test]
fn ac_012_02_koofr_segment_is_atomic_and_self_checking() {
    let client = MemoryWebDav::default();
    let transport = KoofrWebDavTransport::new(client, "workspace", "device-a");
    assert!(transport.is_ok());
    let Some(mut transport) = transport.ok() else {
        return;
    };
    let batch = SyncBatch {
        batch_id: String::from("batch-1"),
        device_id: String::from("device-a"),
        entries: Vec::new(),
        blob_refs: Vec::new(),
    };
    assert!(transport.push_batch(&batch).is_ok());
    let checkpoint = transport.write_checkpoint(123, &"a".repeat(64), b"checkpoint");
    assert!(checkpoint.is_ok());
    let cursors =
        transport.write_cursors(&BTreeMap::from([(String::from("peer"), String::from("7"))]));
    assert!(cursors.is_ok());
    let cursors =
        transport.write_cursors(&BTreeMap::from([(String::from("peer"), String::from("8"))]));
    assert!(cursors.is_ok());
    assert!(transport
        .write_checkpoint(-1, &"a".repeat(64), b"bad")
        .is_err());
    assert!(transport.write_checkpoint(1, "bad", b"bad").is_err());
    let cross_device = SyncBatch {
        device_id: String::from("device-b"),
        ..batch.clone()
    };
    assert!(transport.push_batch(&cross_device).is_err());
    let blob_hash = format!("{:x}", Sha256::digest(b"blob"));
    assert!(transport.put_blob(&blob_hash, b"blob").is_ok());
    let owned_client = MemoryWebDav {
        actor: Some(String::from("device-a")),
        ..MemoryWebDav::default()
    };
    let mut owner_transport =
        KoofrWebDavTransport::new(owned_client, "workspace", "device-a").expect("owner");
    assert!(owner_transport
        .write_cursors(&BTreeMap::from([(String::from("peer"), String::from("1"))]))
        .is_ok());
    let mut cross_transport =
        KoofrWebDavTransport::new(owner_transport.into_client(), "workspace", "device-b")
            .expect("cross-device transport");
    assert!(cross_transport
        .write_checkpoint(1, &"b".repeat(64), b"cross-device")
        .is_err());
    let cross_client = cross_transport.into_client();
    assert_eq!(cross_client.unauthorized_writes, 1);
    let client = transport.into_client();
    assert_eq!(client.moves.len(), 5);
    assert!(client.files.contains_key(
        "/lyo/sync/v1/workspace/devices/device-a/segments/000000000001-batch-1.lseg"
    ));
    assert!(client.files.contains_key(
        "/lyo/sync/v1/workspace/devices/device-a/checkpoints/123-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.lckp"
    ));
    assert!(client
        .files
        .contains_key("/lyo/sync/v1/workspace/devices/device-a/cursors.json"));
    assert!(client.files.contains_key(&format!(
        "/lyo/sync/v1/workspace/blobs/{}/{blob_hash}",
        &blob_hash[..2]
    )));
    assert!(client.files.keys().all(|path| !path.contains("/.tmp-")));
    let segment = client
        .files
        .iter()
        .find(|(path, _)| path.ends_with(".lseg"))
        .map(|(_, bytes)| bytes.clone());
    assert!(segment.is_some());
    if let Some(mut bytes) = segment {
        if let Some(value) = bytes.get_mut(8) {
            *value ^= 1;
        }
        let mut damaged_client = MemoryWebDav::default();
        damaged_client.files.insert(
            String::from(
                "/lyo/sync/v1/workspace/devices/device-b/segments/000000000001-batch-1.lseg",
            ),
            bytes,
        );
        let mut damaged =
            KoofrWebDavTransport::new(damaged_client, "workspace", "device-a").expect("transport");
        assert!(matches!(
            damaged.pull_batches(&BTreeMap::new()),
            Err(CoreError::ChecksumMismatch)
        ));
    }
}

// AC-012-03
#[test]
fn ac_012_03_schema_gate_persists_remote_version_and_blocks_local_write() {
    let storage = VaultStorage::open_in_memory();
    assert!(storage.is_ok());
    let Some(storage) = storage.ok() else {
        return;
    };
    let page = storage.create_page(None, "schema");
    assert!(page.is_ok());
    let Some(page) = page.ok() else {
        return;
    };
    let unknown = DocumentNode {
        kind: String::from("unknown_block"),
        children: Vec::new(),
        attrs: serde_json::json!({
            "original_type": "future_widget",
            "raw": "{\"widget\":\"☕\",\"bytes\":\"00ff\"}",
        })
        .as_object()
        .cloned()
        .unwrap_or_default(),
        text: String::new(),
        marks: BTreeMap::new(),
    };
    let raw_bytes = unknown
        .attrs
        .get("raw")
        .and_then(serde_json::Value::as_str)
        .map(str::as_bytes)
        .map(ToOwned::to_owned)
        .unwrap_or_default();
    let update = build_document_ast(&DocumentNode {
        kind: String::from("doc"),
        children: vec![unknown.clone()],
        attrs: serde_json::Map::new(),
        text: String::new(),
        marks: BTreeMap::new(),
    })
    .and_then(|doc| {
        doc.export(ExportMode::all_updates())
            .map_err(|error| CoreError::Loro(format!("{error}")))
    });
    assert!(update.is_ok());
    let Some(update) = update.ok() else {
        return;
    };
    let mut old_transport = MemoryTransport::new(SyncChannel::Vps);
    old_transport.pulls.push(PulledFixture {
        peer: String::from("sender-v2"),
        cursor: String::from("1"),
        batch: remote_batch(
            "remote-schema",
            vec![entry_with_schema(&page, update.clone(), 2)],
        ),
    });
    assert!(SyncEngine::with_max_supported_schema_version(1)
        .sync_once::<_, MemoryTransport>(
            &storage,
            &temp_blob_root(),
            Some(&mut old_transport),
            None,
            1_000,
        )
        .is_ok());
    let state = storage.load_document_state_with_max_schema(&page, 1);
    assert!(state.is_ok());
    if let Ok(state) = state {
        assert_eq!(state.schema_version, 2);
        assert!(state.read_only);
    }
    let local = storage.apply_document_update(&page, "local-after-schema", &update, "local");
    assert!(matches!(local, Err(CoreError::InvalidInput(_))));
    let revision = storage.create_revision(&page, "manual");
    assert!(revision.is_ok());
    if let Ok(revision) = revision {
        assert!(matches!(
            storage.restore_revision(&page, &revision),
            Err(CoreError::InvalidInput(_))
        ));
    }
    let new_client = VaultStorage::open_in_memory();
    assert!(new_client.is_ok());
    let Some(new_client) = new_client.ok() else {
        return;
    };
    assert!(new_client
        .create_page_with_id(None, "schema", &page)
        .is_ok());
    let reexported = storage
        .load_document_state_with_max_schema(&page, 1)
        .and_then(|state| {
            LoroDoc::from_snapshot(&state.snapshot)
                .map_err(|error| CoreError::Loro(format!("{error}")))
        })
        .and_then(|doc| {
            doc.export(ExportMode::all_updates())
                .map_err(|error| CoreError::Loro(format!("{error}")))
        })
        .expect("reexport from schema-1 storage");
    let mut transport = MemoryTransport::new(SyncChannel::Vps);
    transport.pulls.push(PulledFixture {
        peer: String::from("old-client"),
        cursor: String::from("1"),
        batch: remote_batch(
            "schema-transfer",
            vec![entry_with_schema(&page, reexported, 2)],
        ),
    });
    let sync_root = temp_blob_root();
    assert!(
        SyncEngine::with_max_supported_schema_version(2)
            .sync_once::<_, MemoryTransport>(
                &new_client,
                &sync_root,
                Some(&mut transport),
                None,
                2_000,
            )
            .is_ok()
    );
    let received = new_client
        .load_document_state_with_max_schema(&page, 2)
        .and_then(|state| {
            LoroDoc::from_snapshot(&state.snapshot)
                .map_err(|error| CoreError::Loro(format!("{error}")))
        })
        .map(|doc| extract_document_ast(&doc));
    assert_eq!(
        received
            .ok()
            .and_then(|doc| doc.children.first().cloned())
            .and_then(|doc| doc.attrs.get("raw").cloned())
            .and_then(|value| value.as_str().map(str::as_bytes).map(ToOwned::to_owned)),
        Some(raw_bytes)
    );
}

// AC-012-04
#[test]
fn ac_012_04_bulk_delete_guard_creates_alert_and_undoes() {
    let storage = VaultStorage::open_in_memory();
    assert!(storage.is_ok());
    let Some(storage) = storage.ok() else {
        return;
    };
    let first = storage.create_page(None, "one");
    let second = storage.create_page(None, "two");
    assert!(first.is_ok() && second.is_ok());
    let Some(first) = first.ok() else {
        return;
    };
    let Some(second) = second.ok() else {
        return;
    };
    let policy = BulkDeletePolicy {
        max_pages_per_minute: 2,
        ..BulkDeletePolicy::default()
    };
    assert!(storage
        .soft_delete_page_with_policy(&first, 1_000, &policy)
        .is_ok());
    assert!(storage
        .soft_delete_page_with_policy(&second, 1_001, &policy)
        .is_ok());
    let alerts = storage.list_bulk_delete_alerts();
    assert!(alerts.is_ok());
    let Some(alert) = alerts.ok().and_then(|mut values| values.pop()) else {
        return;
    };
    assert_eq!(alert.kind, "pages_per_minute");
    assert!(storage.undo_bulk_delete_alert(&alert.alert_id).is_ok());
    let tree = storage.list_tree();
    assert!(tree.is_ok());
    if let Ok(tree) = tree {
        assert_eq!(tree.len(), 2);
    }
}

fn remote_batch(id: &str, entries: Vec<lyo_sync_proto::SyncEntry>) -> SyncBatch {
    SyncBatch {
        batch_id: id.into(),
        device_id: "remote".into(),
        entries,
        blob_refs: Vec::new(),
    }
}

fn entry(id: &str, bytes: Vec<u8>) -> lyo_sync_proto::SyncEntry {
    entry_with_schema(id, bytes, 1)
}

fn entry_with_schema(id: &str, bytes: Vec<u8>, schema_version: u32) -> lyo_sync_proto::SyncEntry {
    lyo_sync_proto::SyncEntry {
        doc_id: id.into(),
        schema_version,
        update_bytes: bytes,
    }
}

fn deliver(
    storage: &VaultStorage,
    root: &std::path::Path,
    channel: SyncChannel,
    batches: Vec<SyncBatch>,
) -> lyo_core::SyncReport {
    let mut transport = MemoryTransport::new(channel);
    transport.pulls.extend(
        batches
            .into_iter()
            .enumerate()
            .map(|(i, batch)| PulledFixture {
                peer: "remote".into(),
                cursor: (i + 1).to_string(),
                batch,
            }),
    );
    let engine = SyncEngine::new();
    match channel {
        SyncChannel::Vps => engine.sync_once::<_, MemoryTransport>(
            storage,
            root,
            Some(&mut transport),
            None,
            10_000,
        ),
        SyncChannel::Koofr => engine.sync_once::<MemoryTransport, _>(
            storage,
            root,
            None,
            Some(&mut transport),
            10_000,
        ),
    }
    .expect("sync")
}

// AC-012-01
#[test]
fn rolls_back_every_entry_and_cursor_when_a_batch_is_invalid() {
    let root = temp_blob_root();
    let db = root.join("vault.db");
    let storage = VaultStorage::open(&db).expect("vault");
    let doc = LoroDoc::new();
    doc.get_text("content").insert(0, "durable").expect("edit");
    let bytes = doc.export(ExportMode::all_updates()).expect("bytes");
    let malformed = remote_batch(
        "atomic",
        vec![
            entry("valid", bytes.clone()),
            entry("invalid", b"broken".to_vec()),
        ],
    );
    let rejected = deliver(&storage, &root, SyncChannel::Vps, vec![malformed]);
    assert!(rejected.vps.is_some_and(|health| !health.healthy));
    assert!(matches!(
        storage.load_document_state("valid"),
        Err(CoreError::NotFound)
    ));
    assert!(matches!(
        storage.load_document_state("invalid"),
        Err(CoreError::NotFound)
    ));
    let conn = rusqlite::Connection::open(&db).expect("verification connection");
    let cursors: i64 = conn
        .query_row("SELECT COUNT(*) FROM sync_cursors", [], |row| row.get(0))
        .expect("cursors");
    assert_eq!(cursors, 0);
    let valid = remote_batch("atomic", vec![entry("valid", bytes)]);
    assert_eq!(
        deliver(&storage, &root, SyncChannel::Vps, vec![valid.clone()]).pulled,
        1
    );
    assert_eq!(
        deliver(&storage, &root, SyncChannel::Koofr, vec![valid]).pulled,
        0
    );
    assert_eq!(storage.vault_status().expect("status").pending_outbox, 0);
    drop(conn);
    drop(storage);
    std::fs::remove_dir_all(root).expect("cleanup");
}

// AC-012-01
#[test]
fn keeps_out_of_order_dependencies_across_restarts() {
    let root = temp_blob_root();
    let db = root.join("vault.db");
    let storage = VaultStorage::open(&db).expect("vault");
    let doc = LoroDoc::new();
    let text = doc.get_text("content");
    text.insert(0, "先").expect("first edit");
    let first = doc.export(ExportMode::all_updates()).expect("first delta");
    let vv = doc.oplog_vv();
    text.insert(1, "后").expect("second edit");
    let second = doc.export(ExportMode::updates(&vv)).expect("second delta");
    let dependent = remote_batch("dependent", vec![entry("out-of-order", second)]);
    assert_eq!(
        deliver(&storage, &root, SyncChannel::Vps, vec![dependent]).pulled,
        1
    );
    drop(storage);
    let storage = VaultStorage::open(&db).expect("reopen");
    let dependency = remote_batch("dependency", vec![entry("out-of-order", first)]);
    assert_eq!(
        deliver(&storage, &root, SyncChannel::Koofr, vec![dependency]).pulled,
        1
    );
    let state = storage.load_document_state("out-of-order").expect("merged");
    assert_eq!(
        LoroDoc::from_snapshot(&state.snapshot)
            .expect("snapshot")
            .get_text("content")
            .to_string(),
        "先后"
    );
    assert_eq!(storage.vault_status().expect("status").pending_outbox, 0);
    drop(storage);
    std::fs::remove_dir_all(root).expect("cleanup");
}

// AC-012-04
#[test]
fn protects_remote_bulk_workspace_and_document_edits_and_preserves_revisions() {
    let sender = VaultStorage::open_in_memory().expect("sender");
    let receiver = VaultStorage::open_in_memory().expect("receiver");
    let root = temp_blob_root();
    let page_ids = (0..20)
        .map(|i| {
            sender
                .create_page(None, &format!("page-{i}"))
                .expect("create")
        })
        .collect::<Vec<_>>();
    let id = page_ids.first().expect("body page");
    let state = sender.load_document_state("workspace").expect("workspace");
    let workspace = LoroDoc::from_snapshot(&state.snapshot).expect("base");
    let version = workspace.oplog_vv();
    let base = workspace
        .export(ExportMode::all_updates())
        .expect("base delta");
    let doc = LoroDoc::new();
    let text = doc.get_text("content");
    let original = "原".repeat(1000);
    text.insert(0, &original).expect("insert");
    let body_base = doc.export(ExportMode::all_updates()).expect("body base");
    let body_version = doc.oplog_vv();
    let base_batch = remote_batch("base", vec![entry(id, body_base), entry("workspace", base)]);
    assert_eq!(
        deliver(&receiver, &root, SyncChannel::Vps, vec![base_batch]).pulled,
        1
    );
    assert_eq!(
        receiver.document_plain_text(id).expect("body projection"),
        original
    );

    text.delete(0, 500).expect("delete");
    text.insert(0, &"新".repeat(500)).expect("replace");
    let body_delete = doc
        .export(ExportMode::updates(&body_version))
        .expect("body delta");
    let body_batch = remote_batch("body-delete", vec![entry(id, body_delete)]);
    assert_eq!(
        deliver(&receiver, &root, SyncChannel::Koofr, vec![body_batch]).pulled,
        1
    );
    let alerts = receiver.list_bulk_delete_alerts().expect("body alerts");
    let body_alert = alerts
        .iter()
        .find(|alert| alert.kind == "document_ratio")
        .expect("body alert");
    assert_eq!(body_alert.chars_removed, 500);
    assert_eq!(
        receiver
            .prune_revisions(id, 365 * 86_400_000)
            .expect("prune"),
        0
    );
    receiver
        .undo_bulk_delete_alert(&body_alert.alert_id)
        .expect("undo body");
    assert_eq!(
        receiver.document_plain_text(id).expect("restored body"),
        original
    );

    for id in &page_ids {
        sender.soft_delete_page(id, 1_001).expect("delete page");
    }
    let workspace = LoroDoc::from_snapshot(
        &sender
            .load_document_state("workspace")
            .expect("workspace")
            .snapshot,
    )
    .expect("workspace snapshot");
    let update = workspace
        .export(ExportMode::updates(&version))
        .expect("delete delta");
    let batch = remote_batch("page-delete", vec![entry("workspace", update)]);
    assert_eq!(
        deliver(&receiver, &root, SyncChannel::Koofr, vec![batch]).pulled,
        1
    );
    let alerts = receiver.list_bulk_delete_alerts().expect("page alerts");
    let alert = alerts
        .iter()
        .find(|alert| alert.kind == "pages_per_minute")
        .expect("page alert");
    assert_eq!(alert.deleted_pages, 20);
    assert_eq!(alert.revision_ids.len(), 1);
    receiver
        .undo_bulk_delete_alert(&alert.alert_id)
        .expect("undo pages");
    assert_eq!(receiver.list_tree().expect("restored pages").len(), 20);
    assert!(receiver
        .list_bulk_delete_alerts()
        .expect("handled alerts")
        .iter()
        .all(|alert| alert.dismissed));
    std::fs::remove_dir_all(root).expect("cleanup");
}
