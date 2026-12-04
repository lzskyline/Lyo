#![allow(clippy::expect_used)]

use loro::{ExportMode, LoroDoc, ToJson, TreeParentId};
use lyo_core::{restore_local_snapshot, CoreError, VaultStorage};
use rusqlite::Connection;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

fn temp_path(label: &str) -> PathBuf {
    let mut path = std::env::temp_dir();
    path.push(format!("lyo-{label}-{}.sqlite", std::process::id()));
    let _ = fs::remove_file(&path);
    path
}

fn page_text(storage: &VaultStorage, doc_id: &str) -> String {
    let state = storage.load_document_state(doc_id).expect("document state");
    let doc = LoroDoc::from_snapshot(&state.snapshot).expect("document snapshot");
    doc.try_get_text("content")
        .map(|text| text.to_string())
        .unwrap_or_default()
}

fn workspace_update(from: &VaultStorage, to: &VaultStorage) -> Vec<u8> {
    let source = LoroDoc::from_snapshot(
        &from
            .load_document_state("workspace")
            .expect("source workspace")
            .snapshot,
    )
    .expect("source snapshot");
    let destination = LoroDoc::from_snapshot(
        &to.load_document_state("workspace")
            .expect("destination workspace")
            .snapshot,
    )
    .expect("destination snapshot");
    source
        .export(ExportMode::updates(&destination.oplog_vv()))
        .expect("workspace update")
}

fn assert_tree_is_valid(storage: &VaultStorage) {
    let entries = storage.list_tree().expect("tree");
    let parents = entries
        .iter()
        .map(|entry| (entry.doc_id.clone(), entry.parent_id.clone()))
        .collect::<HashMap<_, _>>();
    for entry in &entries {
        let mut cursor = Some(entry.doc_id.clone());
        let mut seen = HashMap::new();
        while let Some(doc_id) = cursor {
            assert!(seen.insert(doc_id.clone(), ()).is_none(), "cycle in tree");
            cursor = parents.get(&doc_id).cloned().flatten();
        }
    }
}

#[test]
// AC-003-01
fn ac_003_01_wal_migration_and_atomic_schema() {
    let path = temp_path("ac003-01");
    let storage = VaultStorage::open(&path).expect("open test vault");
    let conn = Connection::open(&path).expect("open pragma connection");
    let journal_mode: String = conn
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .expect("journal mode");
    let synchronous: i64 = conn
        .query_row("PRAGMA synchronous", [], |row| row.get(0))
        .expect("synchronous mode");
    let foreign_keys: i64 = conn
        .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
        .expect("foreign keys");
    assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
    assert_eq!(synchronous, 2);
    assert_eq!(foreign_keys, 1);
    let quick_check: String = conn
        .query_row("PRAGMA quick_check", [], |row| row.get(0))
        .expect("quick check");
    assert_eq!(quick_check, "ok");
    drop(conn);
    assert_eq!(
        storage
            .load_document_state("workspace")
            .expect("workspace")
            .schema_version,
        1
    );
    drop(storage);
    let _ = fs::remove_file(path);

    let migrated = temp_path("ac003-01-fixture");
    fs::write(
        &migrated,
        include_bytes!("../../../tests/fixtures/db-versions/v1.sqlite"),
    )
    .expect("copy fixture");
    let upgraded = VaultStorage::open(&migrated).expect("upgrade fixture");
    assert!(upgraded.load_document_state("workspace").is_ok());
    drop(upgraded);
    let parent = migrated.parent().expect("temp parent");
    let has_pre_migration = fs::read_dir(parent)
        .expect("read temp parent")
        .filter_map(|entry| entry.ok())
        .any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .contains("pre_migration")
        });
    assert!(has_pre_migration);
    let _ = fs::remove_file(migrated);
}

#[test]
// AC-003-02
fn ac_003_02_loro_tree_and_schema_gate() {
    let mut storage = VaultStorage::open_in_memory().expect("open memory vault");
    let root = storage.create_page(None, "Root").expect("root");
    let child = storage.create_page(Some(&root), "Child").expect("child");
    let result = storage.move_page(&root, Some(&child), 0);
    assert!(result.is_err());
    let tree = storage.list_tree().expect("tree");
    assert_eq!(tree.len(), 2);
    assert_eq!(
        tree.get(1).and_then(|entry| entry.parent_id.as_deref()),
        Some(root.as_str())
    );
    storage.rebuild_projections().expect("rebuild");

    let left = VaultStorage::open_in_memory().expect("left vault");
    let right = VaultStorage::open_in_memory().expect("right vault");
    let root_a = left.create_page(None, "A").expect("root A");
    let root_b = left.create_page(None, "B").expect("root B");
    let child = left.create_page(Some(&root_a), "Child").expect("child");
    right
        .merge_workspace_update(
            &LoroDoc::from_snapshot(
                &left
                    .load_document_state("workspace")
                    .expect("workspace")
                    .snapshot,
            )
            .expect("workspace snapshot")
            .export(ExportMode::all_updates())
            .expect("initial workspace update"),
        )
        .expect("initial merge");
    left.move_page(&child, Some(&root_b), 0).expect("left move");
    right.move_page(&child, None, 0).expect("right move");
    right
        .merge_workspace_update(&workspace_update(&left, &right))
        .expect("right merge");
    left.merge_workspace_update(&workspace_update(&right, &left))
        .expect("left merge");
    assert_tree_is_valid(&left);
    assert_tree_is_valid(&right);
    let mut left_tree = left
        .list_tree()
        .expect("left tree")
        .into_iter()
        .map(|entry| (entry.doc_id, entry.parent_id, entry.title))
        .collect::<Vec<_>>();
    let mut right_tree = right
        .list_tree()
        .expect("right tree")
        .into_iter()
        .map(|entry| (entry.doc_id, entry.parent_id, entry.title))
        .collect::<Vec<_>>();
    left_tree.sort();
    right_tree.sort();
    assert_eq!(left_tree, right_tree);

    let path = temp_path("ac003-02-schema");
    let storage = VaultStorage::open(&path).expect("schema vault");
    let snapshot = storage
        .load_document_state("workspace")
        .expect("workspace")
        .snapshot;
    drop(storage);
    let conn = Connection::open(&path).expect("schema connection");
    conn.execute(
        "INSERT INTO docs(doc_id,kind,snapshot,snapshot_vv,schema_version,updated_at) VALUES(?1,'page',?2,X'',99,0)",
        rusqlite::params!["future-page", snapshot],
    )
    .expect("future schema row");
    drop(conn);
    let storage = VaultStorage::open(&path).expect("reopen schema vault");
    assert!(
        storage
            .load_document_state("future-page")
            .expect("future document")
            .read_only
    );
    assert!(storage
        .apply_document_update("future-page", "future-batch", &[], "local")
        .is_err());
    let _ = fs::remove_file(path);
}

#[test]
// AC-003-03
fn ac_003_03_trash_preserves_offline_edit() {
    let storage = VaultStorage::open_in_memory().expect("open memory vault");
    let page = storage.create_page(None, "Trash me").expect("page");
    storage.soft_delete_page(&page, 100).expect("delete");
    let editor = LoroDoc::new();
    editor
        .get_text("content")
        .insert(0, "offline edit")
        .expect("edit");
    let update = editor.export(ExportMode::all_updates()).expect("update");
    storage
        .apply_document_update(&page, "batch-trash", &update, "local")
        .expect("persist edit");
    let trash = storage.list_trash().expect("trash");
    assert!(trash
        .iter()
        .any(|entry| entry.doc_id == page && entry.edited_after_delete));
    assert_eq!(
        storage
            .purge_expired_trash(31 * 86_400_000 + 100, 30)
            .expect("purge")
            .len(),
        1
    );
}

#[test]
// AC-003-04
fn ac_003_04_revisions_and_forward_restore() {
    let storage = VaultStorage::open_in_memory().expect("open memory vault");
    let page = storage.create_page(None, "History").expect("page");
    let editor = LoroDoc::new();
    editor.get_text("content").insert(0, "first").expect("edit");
    let update = editor.export(ExportMode::all_updates()).expect("update");
    storage
        .apply_document_update(&page, "batch-history", &update, "local")
        .expect("persist");
    let revision = storage.create_revision(&page, "manual").expect("revision");
    assert_eq!(storage.list_revisions(&page).expect("revisions").len(), 1);
    let _ = storage.restore_revision(&page, &revision).expect("restore");
    assert!(storage
        .list_revisions(&page)
        .expect("revisions")
        .iter()
        .any(|item| item.reason == "pre_restore"));
}

#[test]
// AC-040-02
fn ac_040_02_auto_revision_interval_and_prune_preserve_anchors() {
    let storage = VaultStorage::open_in_memory().expect("open memory vault");
    let page = storage.create_page(None, "Auto history").expect("page");
    let editor = LoroDoc::new();
    editor.get_text("content").insert(0, "first").expect("edit");
    let update = editor.export(ExportMode::all_updates()).expect("update");
    assert!(storage
        .save_document_update(&page, "auto-1", &update, "local", 3_600_000)
        .expect("first save"));
    assert_eq!(
        storage
            .list_revisions(&page)
            .expect("revisions")
            .iter()
            .filter(|revision| revision.reason == "auto")
            .count(),
        1
    );
    editor
        .get_text("content")
        .insert(5, " second")
        .expect("edit");
    let update = editor.export(ExportMode::all_updates()).expect("update");
    assert!(!storage
        .save_document_update(&page, "auto-2", &update, "local", 3_600_001)
        .expect("same interval save"));
    assert_eq!(storage.list_revisions(&page).expect("revisions").len(), 1);
    editor
        .get_text("content")
        .insert(12, " third")
        .expect("edit");
    let update = editor.export(ExportMode::all_updates()).expect("update");
    assert!(storage
        .save_document_update(&page, "auto-3", &update, "local", 7_200_001)
        .expect("next interval save"));
    assert_eq!(
        storage
            .list_revisions(&page)
            .expect("revisions")
            .iter()
            .filter(|revision| revision.reason == "auto")
            .count(),
        2
    );
    let manual = storage.create_revision(&page, "manual").expect("manual");
    let pre = storage.create_revision(&page, "pre_restore").expect("pre");
    storage.prune_revisions(&page, 7_200_001).expect("prune");
    let revisions = storage.list_revisions(&page).expect("revisions");
    assert!(revisions.iter().any(|revision| revision.rev_id == manual));
    assert!(revisions.iter().any(|revision| revision.rev_id == pre));
}

#[test]
// AC-003-04
fn ac_003_04_prune_policy_and_replica_restore() {
    let path = temp_path("ac003-04-policy");
    let storage = VaultStorage::open(&path).expect("policy vault");
    let page = storage.create_page(None, "History").expect("page");
    let editor = LoroDoc::new();
    editor.get_text("content").insert(0, "v1").expect("v1 edit");
    storage
        .apply_document_update(
            &page,
            "history-v1",
            &editor.export(ExportMode::all_updates()).expect("v1 update"),
            "local",
        )
        .expect("persist v1");
    let rev_v1 = storage
        .create_revision(&page, "auto_hourly")
        .expect("v1 revision");
    editor
        .get_text("content")
        .insert(2, "-v2")
        .expect("v2 edit");
    storage
        .apply_document_update(
            &page,
            "history-v2",
            &editor.export(ExportMode::all_updates()).expect("v2 update"),
            "local",
        )
        .expect("persist v2");
    let rev_v2 = storage
        .create_revision(&page, "auto_daily")
        .expect("v2 revision");
    let duplicate_hour = storage
        .create_revision(&page, "auto_hourly")
        .expect("hour duplicate");
    let duplicate_day = storage
        .create_revision(&page, "auto_daily")
        .expect("day duplicate");
    let old = storage
        .create_revision(&page, "auto_daily")
        .expect("old revision");
    let manual = storage
        .create_revision(&page, "manual")
        .expect("manual revision");
    let pre = storage
        .create_revision(&page, "pre_restore")
        .expect("anchor revision");
    let now = 2_000_000_000_000_i64;
    let conn = Connection::open(&path).expect("policy connection");
    conn.execute(
        "UPDATE revisions SET created_at=?1 WHERE rev_id=?2",
        rusqlite::params![now - 1_000, rev_v1],
    )
    .expect("hour timestamp");
    conn.execute(
        "UPDATE revisions SET created_at=?1 WHERE rev_id=?2",
        rusqlite::params![now - 10 * 86_400_000, rev_v2],
    )
    .expect("day timestamp");
    conn.execute(
        "UPDATE revisions SET created_at=?1 WHERE rev_id=?2",
        rusqlite::params![now - 1_500, duplicate_hour],
    )
    .expect("duplicate hour timestamp");
    conn.execute(
        "UPDATE revisions SET created_at=?1 WHERE rev_id=?2",
        rusqlite::params![now - 10 * 86_400_000 - 1_000, duplicate_day],
    )
    .expect("duplicate day timestamp");
    conn.execute(
        "UPDATE revisions SET created_at=?1 WHERE rev_id=?2",
        rusqlite::params![now - 91 * 86_400_000, old],
    )
    .expect("old timestamp");
    conn.execute(
        "UPDATE revisions SET created_at=?1 WHERE rev_id IN (?2,?3)",
        rusqlite::params![now - 100 * 86_400_000, manual, pre],
    )
    .expect("anchor timestamps");
    drop(conn);
    assert!(storage.prune_revisions(&page, now).expect("prune") >= 3);
    let revisions = storage.list_revisions(&page).expect("revisions");
    assert!(revisions.iter().any(|item| item.rev_id == rev_v1));
    assert!(revisions.iter().any(|item| item.rev_id == rev_v2));
    assert!(!revisions.iter().any(|item| item.rev_id == duplicate_hour));
    assert!(!revisions.iter().any(|item| item.rev_id == duplicate_day));
    assert!(!revisions.iter().any(|item| item.rev_id == old));
    assert!(revisions.iter().any(|item| item.rev_id == manual));
    assert!(revisions.iter().any(|item| item.rev_id == pre));

    drop(storage);
    let replica_path = temp_path("ac003-04-replica");
    fs::copy(&path, &replica_path).expect("copy replica");
    let storage = VaultStorage::open(&path).expect("restore source");
    let replica = VaultStorage::open(&replica_path).expect("restore replica");
    let restore_batch = storage
        .restore_revision(&page, &rev_v1)
        .expect("restore v1");
    assert!(!restore_batch.is_empty());
    assert_eq!(page_text(&storage, &page), "v1");
    let source_doc = LoroDoc::from_snapshot(
        &storage
            .load_document_state(&page)
            .expect("source page")
            .snapshot,
    )
    .expect("source page snapshot");
    let replica_doc = LoroDoc::from_snapshot(
        &replica
            .load_document_state(&page)
            .expect("replica page")
            .snapshot,
    )
    .expect("replica page snapshot");
    let restore_update = source_doc
        .export(ExportMode::updates(&replica_doc.oplog_vv()))
        .expect("restore update");
    replica
        .apply_document_update(&page, &restore_batch, &restore_update, "restore")
        .expect("replica restore");
    assert_eq!(page_text(&replica, &page), "v1");
    let _ = fs::remove_file(path);
    let _ = fs::remove_file(replica_path);
}

#[test]
// AC-003-04
fn ac_003_04_restore_replays_doc_tree_container() {
    let storage = VaultStorage::open_in_memory().expect("open tree restore vault");
    let page = storage.create_page(None, "Tree history").expect("page");
    let editor = LoroDoc::new();
    let tree = editor.get_tree("doc");
    tree.enable_fractional_index(0);
    let node = tree.create(TreeParentId::Root).expect("tree node");
    tree.get_meta(node)
        .expect("tree metadata")
        .insert("kind", "paragraph")
        .expect("tree metadata value");
    let v1 = editor
        .export(ExportMode::all_updates())
        .expect("tree v1 update");
    storage
        .apply_document_update(&page, "tree-v1", &v1, "local")
        .expect("persist tree v1");
    let revision = storage
        .create_revision(&page, "manual")
        .expect("tree revision");
    tree.delete(node).expect("delete tree node");
    let v2 = editor
        .export(ExportMode::all_updates())
        .expect("tree v2 update");
    storage
        .apply_document_update(&page, "tree-v2", &v2, "local")
        .expect("persist tree v2");
    storage
        .restore_revision(&page, &revision)
        .expect("restore tree revision");
    let state = storage.load_document_state(&page).expect("tree page state");
    let restored = LoroDoc::from_snapshot(&state.snapshot).expect("tree page snapshot");
    let restored_tree = restored.try_get_tree("doc").expect("restored doc tree");
    assert_eq!(restored_tree.get_nodes(false).len(), 1);
    let restored_node = restored_tree
        .get_nodes(false)
        .into_iter()
        .next()
        .expect("restored node");
    let metadata = restored_tree
        .get_meta(restored_node.id)
        .expect("restored metadata");
    assert_eq!(
        metadata
            .get("kind")
            .expect("kind")
            .get_deep_value()
            .to_json_value(),
        "paragraph"
    );
}

#[test]
// AC-003-05
fn ac_003_05_projection_and_rolling_snapshot_round_trip() {
    let storage = VaultStorage::open_in_memory().expect("open memory vault");
    let page = storage.create_page(None, "Projected").expect("page");
    let editor = LoroDoc::new();
    editor
        .get_text("content")
        .insert(0, "hash me")
        .expect("edit");
    let update = editor.export(ExportMode::all_updates()).expect("update");
    storage
        .apply_document_update(&page, "batch-projection", &update, "local")
        .expect("persist");
    let before = storage.projected_content_hash(&page).expect("hash");
    let mut rebuilt = storage;
    rebuilt.rebuild_projections().expect("rebuild");
    assert_eq!(before, rebuilt.projected_content_hash(&page).expect("hash"));
    let snapshots = std::env::temp_dir().join(format!("lyo-snapshots-{}", std::process::id()));
    let _ = fs::remove_dir_all(&snapshots);
    let snapshot = rebuilt
        .create_local_snapshot(&snapshots, 1_700_000_000_000)
        .expect("snapshot");
    let target = temp_path("ac003-05-restored");
    restore_local_snapshot(&snapshot, &target).expect("restore snapshot");
    assert!(target.exists());
    let mut tampered = fs::read(&snapshot).expect("read snapshot");
    if let Some(first) = tampered.first_mut() {
        *first ^= 1;
    }
    fs::write(&snapshot, tampered).expect("tamper snapshot");
    assert!(matches!(
        restore_local_snapshot(&snapshot, &target),
        Err(CoreError::ChecksumMismatch)
    ));
    let _ = fs::remove_dir_all(snapshots);
    let _ = fs::remove_file(target);
}

#[test]
// AC-003-05
fn ac_003_05_snapshot_cleanup_keeps_rolling_window() {
    let storage = VaultStorage::open_in_memory().expect("open memory vault");
    let snapshots =
        std::env::temp_dir().join(format!("lyo-snapshots-window-{}", std::process::id()));
    let _ = fs::remove_dir_all(&snapshots);
    let base = 1_700_000_000_000_i64;
    for index in 0..64_i64 {
        storage
            .create_local_snapshot(&snapshots, base + index * 3_600_000)
            .expect("rolling snapshot");
    }
    let snapshot_count = fs::read_dir(&snapshots)
        .expect("snapshot directory")
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.path().extension().and_then(|value| value.to_str()) == Some("zst"))
        .count();
    assert!(snapshot_count >= 48);
    assert!(snapshot_count <= 62);
    let _ = fs::remove_dir_all(snapshots);
}

#[test]
// AC-003-05
fn ac_003_05_rebuild_preserves_content_hash_and_recent_access() {
    let path = temp_path("ac003-05-rebuild");
    let storage = VaultStorage::open(&path).expect("open rebuild vault");
    let parent = storage.create_page(None, "Parent").expect("parent");
    let page = storage.create_page(None, "Page").expect("page");
    let editor = LoroDoc::new();
    editor
        .get_text("content")
        .insert(0, "stable body")
        .expect("body");
    storage
        .apply_document_update(
            &page,
            "rebuild-body",
            &editor
                .export(ExportMode::all_updates())
                .expect("body update"),
            "local",
        )
        .expect("persist body");
    storage
        .record_page_opened(&page, 1_234_567)
        .expect("record access");
    let before = storage
        .list_tree()
        .expect("tree before")
        .into_iter()
        .find(|entry| entry.doc_id == page)
        .expect("page before");
    let hash = storage.projected_content_hash(&page).expect("hash before");
    assert_eq!(page_text(&storage, &page), "stable body");
    storage.rename_page(&page, "Renamed").expect("rename");
    storage.move_page(&page, Some(&parent), 0).expect("move");
    let mut rebuilt = storage;
    rebuilt.rebuild_projections().expect("rebuild projections");
    let after = rebuilt
        .list_tree()
        .expect("tree after")
        .into_iter()
        .find(|entry| entry.doc_id == page)
        .expect("page after");
    assert_eq!(page_text(&rebuilt, &page), "stable body");
    assert_eq!(
        rebuilt.projected_content_hash(&page).expect("hash after"),
        hash
    );
    assert_eq!(after.opened_at, before.opened_at);
    assert_eq!(after.opened_at, Some(1_234_567));
    assert_eq!(after.parent_id, Some(parent));
    assert_eq!(after.title, "Renamed");
    drop(rebuilt);
    let conn = Connection::open(&path).expect("fts connection");
    let count: i64 = conn
        .query_row(
            "SELECT count(*) FROM doc_fts WHERE doc_id=?1",
            rusqlite::params![page],
            |row| row.get(0),
        )
        .expect("fts row count");
    assert_eq!(count, 1);
    let _ = fs::remove_file(path);
}
