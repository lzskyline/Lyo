#![allow(clippy::expect_used)]

use loro::{ExportMode, LoroDoc};
use lyo_core::VaultStorage;
use rusqlite::Connection;
use std::fs;
use std::path::PathBuf;
use std::time::Instant;

fn temp_path(label: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("lyo-f042-{label}-{}.sqlite", std::process::id()));
    let _ = fs::remove_file(&path);
    path
}

fn text_update(storage: &VaultStorage, doc_id: &str, text: &str) -> Vec<u8> {
    let state = storage.load_document_state(doc_id).expect("document state");
    let doc = LoroDoc::from_snapshot(&state.snapshot).expect("document snapshot");
    doc.get_text("content")
        .insert(0, text)
        .expect("insert text");
    doc.export(ExportMode::all_updates())
        .expect("export update")
}

#[test]
// AC-042-01
fn ac_042_01_persisted_change_short_circuit_and_limited_tree_queries() {
    let storage = VaultStorage::open_in_memory().expect("vault");
    let first = storage.create_page(None, "First").expect("page");
    let second = storage.create_page(None, "Second").expect("page");
    storage.record_page_opened(&first, 10).expect("opened");
    storage.record_page_opened(&second, 20).expect("opened");
    let update = text_update(&storage, &first, "# Heading\nbody");
    let first_save = storage
        .save_document_update_with_change(&first, "batch-042", &update, "local", 30)
        .expect("save");
    let duplicate = storage
        .save_document_update_with_change(&first, "batch-042", &update, "local", 31)
        .expect("duplicate save");
    assert!(first_save.0);
    assert!(!duplicate.0);
    assert_eq!(storage.list_recent(1).expect("recent").len(), 1);
    assert!(storage
        .list_recent(1)
        .expect("recent")
        .first()
        .and_then(|entry| entry.opened_at)
        .is_some());
    storage.soft_delete_page(&second, 40).expect("trash");
    assert_eq!(storage.list_trash().expect("trash").len(), 1);
}

#[test]
// AC-042-02
fn ac_042_02_additive_indexes_preserve_link_and_chunk_results() {
    let path = temp_path("indexes");
    let storage = VaultStorage::open(&path).expect("vault");
    let target = storage.create_page(None, "Target").expect("target");
    let source = storage.create_page(None, "Source").expect("source");
    let update = text_update(&storage, &source, &format!("# Heading\n[[{}]]", target));
    storage
        .apply_document_update(&source, "link-batch", &update, "local")
        .expect("link update");
    let backlinks = storage.list_backlinks(&target).expect("backlinks");
    let chunks = storage.list_doc_chunks(&source).expect("chunks");
    assert_eq!(backlinks.len(), 1);
    assert!(!chunks.is_empty());
    drop(storage);

    let connection = Connection::open(&path).expect("sqlite");
    connection
        .execute("DROP INDEX idx_links_dst", [])
        .expect("drop link index for baseline");
    connection
        .execute("DROP INDEX idx_chunks_doc_id", [])
        .expect("drop chunk index for baseline");
    let link_baseline: String = connection
        .query_row(
            "EXPLAIN QUERY PLAN SELECT l.src FROM links l WHERE l.dst=?1",
            [target.as_str()],
            |row| row.get(3),
        )
        .expect("baseline link plan");
    let chunk_baseline: String = connection
        .query_row(
            "EXPLAIN QUERY PLAN SELECT chunk_id FROM chunks WHERE doc_id=?1",
            [source.as_str()],
            |row| row.get(3),
        )
        .expect("baseline chunk plan");
    assert!(link_baseline.contains("SCAN l"), "{link_baseline}");
    assert!(chunk_baseline.contains("SCAN chunks"), "{chunk_baseline}");
    connection
        .execute("CREATE INDEX idx_links_dst ON links(dst)", [])
        .expect("restore link index");
    connection
        .execute("CREATE INDEX idx_chunks_doc_id ON chunks(doc_id)", [])
        .expect("restore chunk index");
    let link_plan: String = connection
        .query_row(
            "EXPLAIN QUERY PLAN SELECT l.src FROM links l WHERE l.dst=?1",
            [target.as_str()],
            |row| row.get(3),
        )
        .expect("link plan");
    let chunk_plan: String = connection
        .query_row(
            "EXPLAIN QUERY PLAN SELECT chunk_id FROM chunks WHERE doc_id=?1",
            [source.as_str()],
            |row| row.get(3),
        )
        .expect("chunk plan");
    assert!(link_plan.contains("idx_links_dst"), "{link_plan}");
    assert!(chunk_plan.contains("idx_chunks_doc_id"), "{chunk_plan}");
    drop(connection);
    let _ = fs::remove_file(path);
}

#[test]
// AC-042-03
fn ac_042_03_rebuild_and_reopen_keep_saved_data_and_indexes() {
    let path = temp_path("reopen");
    let mut storage = VaultStorage::open(&path).expect("vault");
    let page = storage.create_page(None, "Stable").expect("page");
    let update = text_update(&storage, &page, "stable content");
    storage
        .apply_document_update(&page, "stable-batch", &update, "local")
        .expect("update");
    storage.rebuild_projections().expect("rebuild");
    let before = storage.list_doc_chunks(&page).expect("chunks");
    drop(storage);
    let reopened = VaultStorage::open(&path).expect("reopen");
    assert_eq!(before, reopened.list_doc_chunks(&page).expect("chunks"));
    let _ = fs::remove_file(path);
}

#[test]
// AC-042-04
fn ac_042_04_perf_measurements_are_recorded_for_regression_budget() {
    let path = temp_path("perf");
    let storage = VaultStorage::open(&path).expect("vault");
    for index in 0..300 {
        let page = storage
            .create_page(None, &format!("Page {index}"))
            .expect("page");
        storage
            .record_page_opened(&page, i64::from(index))
            .expect("opened");
    }
    let recent_start = Instant::now();
    let recent = storage.list_recent(50).expect("recent");
    let recent_ms = recent_start.elapsed().as_secs_f64() * 1000.0;
    let trash_start = Instant::now();
    let trash = storage.list_trash().expect("trash");
    let trash_ms = trash_start.elapsed().as_secs_f64() * 1000.0;
    println!("f042 list_recent_300_pages_ms={recent_ms:.3} list_trash_300_pages_ms={trash_ms:.3} recent={} trash={}", recent.len(), trash.len());
    assert_eq!(recent.len(), 50);
    assert!(trash.is_empty());
    let _ = fs::remove_file(path);
}
