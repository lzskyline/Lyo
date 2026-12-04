#![allow(clippy::expect_used, clippy::indexing_slicing, unused_mut)]

mod support;

use loro::{ExportMode, LoroDoc};
use lyo_core::blobs::BlobMeta;
use lyo_core::projection::{BacklinkEntry, DocChunk, LinkEntry, OutlineItem};
use lyo_core::search::PageSearchHit;
use lyo_core::{CoreError, VaultStorage};
use rusqlite::Connection;
use std::fs;
use std::time::Instant;
use support::perf_budget;

#[test]
fn validates_performance_budget_scale() {
    use support::parse_perf_budget_scale;

    assert_eq!(parse_perf_budget_scale("1"), Some(1.0));
    assert_eq!(parse_perf_budget_scale("4"), Some(4.0));
    assert_eq!(parse_perf_budget_scale(" 1.5e0 "), Some(1.5));
    for value in ["", "0.01", "-1", "NaN", "Infinity", "1e999", "0x4", "4x"] {
        assert_eq!(parse_perf_budget_scale(value), None, "{value:?}");
    }
}

fn page_with_text(storage: &VaultStorage, title: &str, text: &str) -> String {
    let doc_id = storage.create_page(None, title).expect("page");
    let doc = LoroDoc::new();
    doc.get_text("content").insert(0, text).expect("text");
    let update = doc.export(ExportMode::all_updates()).expect("update");
    storage
        .apply_document_update(&doc_id, &format!("batch-{title}"), &update, "local")
        .expect("persist");
    doc_id
}

#[test]
// AC-004-01
fn ac_004_01_search_short_long_rank_and_soft_delete() {
    let storage = VaultStorage::open_in_memory().expect("vault");
    let title_hit = page_with_text(&storage, "中文标题", "普通正文");
    let body_hit = page_with_text(&storage, "普通标题", "中文正文内容");
    storage
        .record_page_opened(&body_hit, 2_000)
        .expect("opened");
    storage
        .record_page_opened(&title_hit, 1_000)
        .expect("opened");
    let short: Vec<PageSearchHit> = storage.search_pages("中", 10, false).expect("short");
    assert_eq!(short.len(), 2);
    assert_eq!(short[0].doc_id, title_hit);
    assert!(short[0].snippet.contains("<b>中</b>"));
    assert!(storage.search_pages("中文", 10, false).is_ok());
    storage.soft_delete_page(&body_hit, 3_000).expect("delete");
    assert!(storage
        .search_pages("中文", 10, false)
        .expect("live")
        .iter()
        .all(|hit| hit.doc_id != body_hit));
    assert!(storage
        .search_pages("中文", 10, true)
        .expect("trash")
        .iter()
        .any(|hit| hit.doc_id == body_hit));
}

#[test]
// AC-004-01
fn ac_004_01_search_10k_pages_p95_under_budget() {
    let budget_ms = perf_budget(30.0);
    let path = std::env::temp_dir().join(format!("lyo-f004-search-{}.sqlite", std::process::id()));
    let _ = fs::remove_file(&path);
    let storage = VaultStorage::open(&path).expect("vault");
    drop(storage);
    let conn = Connection::open(&path).expect("seed connection");
    let tx = conn.unchecked_transaction().expect("seed transaction");
    for index in 0_i64..10_000_i64 {
        let doc_id = format!("bench-{index:05}");
        let title = if index % 100 == 0 {
            "中文标题"
        } else {
            "普通标题"
        };
        let body = if index % 2 == 0 {
            "中文正文内容"
        } else {
            "其他正文"
        };
        tx.execute(
            "INSERT INTO page_index(doc_id,title,plain_text,content_hash,updated_at) VALUES(?1,?2,?3,'',0)",
            rusqlite::params![doc_id, title, body],
        )
        .expect("seed page");
        tx.execute(
            "INSERT INTO doc_fts(doc_id,title,plain_text,content_hash) VALUES(?1,?2,?3,'')",
            rusqlite::params![doc_id, title, body],
        )
        .expect("seed fts");
    }
    tx.commit().expect("seed commit");
    drop(conn);
    let storage = VaultStorage::open(&path).expect("reopen vault");
    let mut samples = Vec::new();
    for _ in 0..50 {
        let start = Instant::now();
        let hits = storage.search_pages("中文", 20, false).expect("search");
        assert!(!hits.is_empty());
        samples.push(start.elapsed().as_secs_f64() * 1000.0);
    }
    samples.sort_by(f64::total_cmp);
    let p95_index = (samples.len() * 95).div_ceil(100).saturating_sub(1);
    let p95 = samples.get(p95_index).copied().unwrap_or(f64::INFINITY);
    eprintln!("metric search_10k_p95_ms={p95:.3}");
    assert!(
        p95 <= budget_ms,
        "10k search p95 {p95:.3} ms exceeds {budget_ms:.3} ms"
    );
    let _ = fs::remove_file(path);
}

#[test]
// AC-004-02
fn ac_004_02_links_mentions_backlinks_and_outline_rebuild() {
    let mut storage = VaultStorage::open_in_memory().expect("vault");
    let target = page_with_text(&storage, "Target", "目标");
    let source = page_with_text(&storage, "Source", &format!("[[{target}#设计|跳转]]"));
    let outgoing: Vec<LinkEntry> = storage.list_outgoing_links(&source).expect("outgoing");
    assert_eq!(outgoing[0].target_doc_id, target);
    assert_eq!(outgoing[0].anchor, "跳转");
    let backlinks: Vec<BacklinkEntry> = storage.list_backlinks(&target).expect("backlinks");
    assert_eq!(backlinks[0].source_doc_id, source);
    let outline: Vec<OutlineItem> = storage.extract_outline(&source).expect("outline");
    assert!(outline.is_empty());
    storage.rebuild_projections().expect("rebuild");
    assert_eq!(
        storage
            .list_outgoing_links(&source)
            .expect("outgoing")
            .len(),
        1
    );
}

#[test]
// AC-004-03
fn ac_004_03_chunks_hash_and_incremental_identity() {
    let mut storage = VaultStorage::open_in_memory().expect("vault");
    let page = page_with_text(&storage, "Chunks", "# 总览\n正文\n## 同步设计\n细节");
    let first: Vec<DocChunk> = storage.list_doc_chunks(&page).expect("chunks");
    assert!(!first.is_empty());
    assert!(first.iter().all(|chunk| chunk.embedding.is_none()));
    assert!(first.iter().all(|chunk| !chunk.hash.is_empty()));
    storage.rebuild_projections().expect("rebuild");
    let second = storage.list_doc_chunks(&page).expect("chunks");
    assert_eq!(
        first.iter().map(|chunk| &chunk.hash).collect::<Vec<_>>(),
        second.iter().map(|chunk| &chunk.hash).collect::<Vec<_>>()
    );
}

#[test]
// AC-004-04
fn ac_004_04_cas_integrity_upload_and_svg_lru() {
    let budget_ms = perf_budget(5.0);
    let storage = VaultStorage::open_in_memory().expect("vault");
    let root = std::env::temp_dir().join(format!("lyo-f004-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let first: BlobMeta = storage
        .put_blob(&root, b"svg", "image/svg+xml", Some(10), Some(20))
        .expect("blob");
    let second = storage
        .put_blob(&root, b"svg", "image/svg+xml", None, None)
        .expect("dedup");
    assert_eq!(first.sha256, second.sha256);
    assert_eq!(
        storage.get_blob(&root, &first.sha256).expect("read"),
        b"svg"
    );
    let blob_path = root.join(&first.sha256[..2]).join(&first.sha256);
    fs::write(&blob_path, b"tampered").expect("tamper");
    assert!(matches!(
        storage.get_blob(&root, &first.sha256),
        Err(CoreError::ChecksumMismatch)
    ));
    fs::write(&blob_path, b"svg").expect("restore");
    assert!(matches!(
        storage.get_blob(&root, "../bad"),
        Err(CoreError::InvalidInput(_))
    ));
    storage
        .mark_blob_uploaded(&first.sha256, "vps")
        .expect("mark");
    assert!(storage
        .list_pending_blob_uploads("vps")
        .expect("pending")
        .is_empty());
    storage
        .put_diagram_svg("k1", "mermaid", "<svg/>")
        .expect("svg");
    let started = Instant::now();
    assert_eq!(
        storage.get_diagram_svg("k1").expect("hit").as_deref(),
        Some("<svg/>")
    );
    let hit_ms = started.elapsed().as_secs_f64() * 1000.0;
    eprintln!("metric svg_cache_hit_ms={hit_ms:.3}");
    assert!(
        hit_ms <= budget_ms,
        "SVG cache hit {hit_ms:.3} ms exceeds {budget_ms:.3} ms"
    );
    assert_eq!(storage.prune_diagram_cache(0).expect("prune"), 1);
    assert!(storage.get_diagram_svg("k1").expect("miss").is_none());
    let _ = fs::remove_dir_all(root);
}
