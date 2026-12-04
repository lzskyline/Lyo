#![allow(clippy::expect_used)]

use loro::{ExportMode, LoroDoc};
use lyo_core::{storage::TrashPageMode, PageEntry, VaultStorage};

fn workspace(vault: &VaultStorage) -> LoroDoc {
    let state = vault.load_document_state("workspace").expect("workspace");
    LoroDoc::from_snapshot(&state.snapshot).expect("workspace snapshot")
}

fn write_body(vault: &VaultStorage, id: &str) {
    write_text(vault, id, "searchable body");
}

fn write_text(vault: &VaultStorage, id: &str, text: &str) {
    let doc = LoroDoc::new();
    doc.get_text("content").insert(0, text).expect("text");
    let update = doc.export(ExportMode::all_updates()).expect("update");
    vault
        .apply_document_update(id, &format!("body-{id}"), &update, "local")
        .expect("persist body");
}

fn page<'a>(pages: &'a [PageEntry], id: &str) -> &'a PageEntry {
    pages.iter().find(|page| page.doc_id == id).expect("page")
}

#[test]
// AC-029-02
fn missing_and_empty_titles_share_search_and_export_behavior() {
    let mut vault = VaultStorage::open_in_memory().expect("vault");
    let empty = vault.create_page(None, "").expect("empty");
    let missing = vault.create_page(None, "initial").expect("missing");
    vault.rename_page(&empty, "formerly named").expect("name");
    vault.rename_page(&empty, "").expect("clear");

    let doc = workspace(&vault);
    let before = doc.oplog_vv();
    let tree = doc.get_tree("pages");
    let missing_node = tree
        .nodes()
        .into_iter()
        .find(|node| {
            tree.get_meta(*node)
                .expect("meta")
                .get("doc_id")
                .and_then(|value| value.into_value().ok())
                .and_then(|value| value.into_string().ok())
                .is_some_and(|id| id.as_str() == missing)
        })
        .expect("missing title node");
    tree.get_meta(missing_node)
        .expect("meta")
        .delete("title")
        .expect("remove meta key");
    vault
        .merge_workspace_update(&doc.export(ExportMode::updates(&before)).expect("update"))
        .expect("merge");

    write_text(&vault, &empty, &format!("searchable body [[{missing}]]"));
    write_body(&vault, &missing);
    vault.rebuild_projections().expect("rebuild");
    let tree = vault.list_tree().expect("tree");
    assert_eq!(page(&tree, &empty).title, "");
    assert_eq!(page(&tree, &missing).title, "");
    let hits = vault.search_pages("searchable", 10, false).expect("search");
    assert_eq!(hits.len(), 2);
    assert!(hits.iter().all(|hit| hit.title.is_empty()));
    assert!(vault
        .search_pages("未命名页面", 10, false)
        .expect("search")
        .is_empty());
    let backlinks = vault.list_backlinks(&missing).expect("backlinks");
    let backlink = backlinks.first().expect("untitled backlink");
    assert_eq!(backlink.source_doc_id, empty);
    assert_eq!(backlink.source_title, "");

    let dir = std::env::temp_dir().join(format!("lyo-f029-{empty}"));
    let blobs = dir.join("blobs");
    let export = vault
        .export_page_markdown(&empty, &dir, &blobs)
        .expect("Markdown");
    assert_eq!(export.exported_pages, 1);
    let markdown = std::fs::read_to_string(dir.join("Untitled.md")).expect("fallback filename");
    assert!(!markdown.lines().any(|line| line.trim_end() == "#"));
    let (pdf, _) = vault
        .export_page_pdf_bytes(&empty, &blobs, "light")
        .expect("Typst PDF");
    assert!(pdf.starts_with(b"%PDF-"));
    std::fs::remove_dir_all(dir).expect("clean export");
}

#[test]
// AC-029-04
fn restoring_a_child_detaches_it_from_its_deleted_parent() {
    let vault = VaultStorage::open_in_memory().expect("vault");
    let root = vault.create_page(None, "root").expect("root");
    let parent = vault.create_page(Some(&root), "parent").expect("parent");
    let child = vault.create_page(Some(&parent), "child").expect("child");
    vault.soft_delete_page(&child, 100).expect("delete child");
    vault.soft_delete_page(&parent, 200).expect("delete parent");

    vault.restore_page(&child).expect("restore child");
    let tree = vault.list_tree().expect("tree");
    assert_eq!(
        page(&tree, &child).parent_id.as_deref(),
        Some(root.as_str())
    );
    assert_eq!(vault.list_trash().expect("trash").len(), 1);
}

#[test]
// AC-029-05
fn purging_legacy_trash_keeps_live_and_unexpired_descendants() {
    let vault = VaultStorage::open_in_memory().expect("vault");
    let root = vault.create_page(None, "root").expect("root");
    let expired = vault.create_page(Some(&root), "expired").expect("expired");
    let later = vault.create_page(Some(&expired), "later").expect("later");
    let nested_expired = vault.create_page(Some(&later), "nested").expect("nested");
    let live = vault
        .create_page(Some(&nested_expired), "live")
        .expect("live");
    write_body(&vault, &live);
    write_body(&vault, &later);
    vault
        .soft_delete_page(&expired, 100)
        .expect("delete expired");
    vault
        .soft_delete_page(&nested_expired, 200)
        .expect("delete nested");
    vault.soft_delete_page(&later, 500).expect("delete later");

    assert_eq!(
        vault.purge_expired_trash(300, 0).expect("purge"),
        vec![expired, nested_expired]
    );
    let trash = vault.list_trash().expect("trash");
    assert_eq!(
        page(&trash, &later).parent_id.as_deref(),
        Some(root.as_str())
    );
    let tree = vault.list_tree().expect("tree");
    assert_eq!(page(&tree, &live).parent_id.as_deref(), Some(root.as_str()));
    for id in [&live, &later] {
        let snapshot = vault.load_document_state(id).expect("document").snapshot;
        let doc = LoroDoc::from_snapshot(&snapshot).expect("snapshot");
        assert_eq!(doc.get_text("content").to_string(), "searchable body");
    }
    let hits = vault.search_pages("searchable", 10, false).expect("search");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits.first().expect("hit").doc_id, live);
}

#[test]
// AC-029-03, AC-029-04
fn cascade_uses_one_workspace_update_and_restores_only_its_batch() {
    let vault = VaultStorage::open_in_memory().expect("vault");
    let parent = vault.create_page(None, "parent").expect("parent");
    let child = vault.create_page(Some(&parent), "child").expect("child");
    let leaf = vault.create_page(Some(&child), "leaf").expect("leaf");
    let older = vault.create_page(Some(&parent), "older").expect("older");
    let survivor = vault
        .create_page(Some(&older), "survivor")
        .expect("survivor");
    vault
        .soft_delete_page(&older, 100)
        .expect("legacy deletion");
    let pending = vault.vault_status().expect("status").pending_outbox;
    vault
        .soft_delete_page_with_mode(&parent, 100, TrashPageMode::WithChildren)
        .expect("cascade");
    assert_eq!(
        vault.vault_status().expect("status").pending_outbox,
        pending + 2
    );
    assert!(vault.list_tree().expect("tree").is_empty());
    let trash = vault.list_trash().expect("trash");
    assert_eq!(page(&trash, &older).deleted_at, Some(100));
    for id in [&parent, &child, &leaf, &survivor] {
        assert_eq!(page(&trash, id).deleted_at, Some(101));
    }
    write_body(&vault, &leaf);
    assert!(page(&vault.list_trash().expect("edited trash"), &leaf).edited_after_delete);
    vault.restore_page(&parent).expect("restore cascade");
    let tree = vault.list_tree().expect("tree");
    assert_eq!(
        page(&tree, &child).parent_id.as_deref(),
        Some(parent.as_str())
    );
    assert_eq!(
        page(&tree, &leaf).parent_id.as_deref(),
        Some(child.as_str())
    );
    assert_eq!(
        page(&tree, &survivor).parent_id.as_deref(),
        Some(parent.as_str())
    );
    assert_eq!(
        vault
            .list_trash()
            .expect("trash")
            .first()
            .expect("older")
            .doc_id,
        older
    );
    assert_eq!(vault.list_trash().expect("trash").len(), 1);
}

#[test]
// AC-029-03, AC-029-05
fn deleting_only_the_parent_preserves_child_order_and_content_after_purge() {
    let vault = VaultStorage::open_in_memory().expect("vault");
    let root = vault.create_page(None, "root").expect("root");
    let before = vault.create_page(Some(&root), "before").expect("before");
    let parent = vault.create_page(Some(&root), "parent").expect("parent");
    let after = vault.create_page(Some(&root), "after").expect("after");
    let first = vault.create_page(Some(&parent), "first").expect("first");
    let second = vault.create_page(Some(&parent), "second").expect("second");
    let leaf = vault.create_page(Some(&first), "leaf").expect("leaf");
    write_body(&vault, &first);
    vault
        .soft_delete_page_with_mode(&parent, 100, TrashPageMode::OnlyThis)
        .expect("parent only");
    assert_eq!(vault.list_trash().expect("trash").len(), 1);
    assert_eq!(
        vault.purge_expired_trash(120, 0).expect("purge"),
        vec![parent]
    );
    let tree = vault.list_tree().expect("tree");
    let children = tree
        .iter()
        .filter(|page| page.parent_id.as_deref() == Some(&root))
        .map(|page| page.doc_id.as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        children,
        [&before, &first, &second, &after].map(String::as_str)
    );
    assert_eq!(
        page(&tree, &leaf).parent_id.as_deref(),
        Some(first.as_str())
    );
    assert_eq!(
        vault.document_plain_text(&first).expect("body"),
        "searchable body"
    );
}

#[test]
// AC-029-03, AC-029-05
fn bulk_delete_guard_protects_an_entire_cascade_from_purge() {
    let vault = VaultStorage::open_in_memory().expect("vault");
    let root = vault.create_page(None, "root").expect("root");
    for _ in 0..19 {
        vault.create_page(Some(&root), "child").expect("child");
    }
    vault
        .soft_delete_page_with_mode(&root, 100, TrashPageMode::WithChildren)
        .expect("cascade");
    let alerts = vault.list_bulk_delete_alerts().expect("alerts");
    let alert = alerts.first().expect("bulk delete alert");
    assert_eq!(alert.deleted_pages, 20);
    assert!(vault.purge_expired_trash(200, 0).expect("purge").is_empty());
    assert_eq!(vault.list_trash().expect("trash").len(), 20);
}
