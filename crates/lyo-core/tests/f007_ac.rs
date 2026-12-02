#![allow(clippy::expect_used)]

use loro::{ExportMode, LoroDoc, LoroList, LoroMap, LoroText};
use lyo_core::{backup::WebDavUploadSink, CoreError, DiffKind, VaultStorage};
use std::{collections::HashMap, fs};

#[derive(Default)]
struct MemoryWebDav {
    files: HashMap<String, Vec<u8>>,
    moves: Vec<String>,
    corrupt_size: bool,
}

impl WebDavUploadSink for MemoryWebDav {
    fn put_bytes(&mut self, path: &str, bytes: &[u8]) -> lyo_core::Result<()> {
        assert!(path.starts_with("/lyo/backup/devices/dev/.tmp-"));
        self.files.insert(String::from(path), bytes.to_vec());
        Ok(())
    }
    fn move_path(&mut self, from: &str, to: &str) -> lyo_core::Result<()> {
        let bytes = self.files.remove(from).ok_or(CoreError::NotFound)?;
        self.files.insert(String::from(to), bytes);
        self.moves.push(String::from(to));
        Ok(())
    }
    fn head_size(&mut self, path: &str) -> lyo_core::Result<u64> {
        let bytes = self.files.get(path).ok_or(CoreError::NotFound)?;
        Ok(bytes.len() as u64 + u64::from(self.corrupt_size))
    }
}

#[test]
// AC-007-01 AC-007-03 AC-007-04
fn ac_007_richtext_search_outline_backlink_and_forward_restore() {
    let storage = VaultStorage::open_in_memory().expect("vault");
    let page = storage.create_page(None, "记录").expect("page");
    let target = storage.create_page(None, "目标").expect("target");
    let editor = LoroDoc::new();
    let root = editor.get_map("doc");
    root.insert("nodeName", "doc").expect("root kind");
    let blocks = root
        .insert_container("children", LoroList::new())
        .expect("body");
    let heading = blocks.push_container(LoroMap::new()).expect("heading");
    heading.insert("nodeName", "heading").expect("heading kind");
    heading
        .insert_container("attributes", LoroMap::new())
        .expect("attributes")
        .insert("level", 2_i64)
        .expect("level");
    heading
        .insert_container("children", LoroList::new())
        .expect("children")
        .push_container(LoroText::new())
        .expect("text")
        .insert(0, "中文标题")
        .expect("insert");
    let paragraph = blocks.push_container(LoroMap::new()).expect("paragraph");
    paragraph
        .insert("nodeName", "paragraph")
        .expect("paragraph kind");
    let body = paragraph
        .insert_container("children", LoroList::new())
        .expect("children")
        .push_container(LoroText::new())
        .expect("text");
    body.insert(0, &format!("第一段 [[{target}]]"))
        .expect("insert body");
    let before = editor.export(ExportMode::all_updates()).expect("encode");
    storage
        .apply_document_update(&page, "before", &before, "local")
        .expect("persist");
    assert_eq!(
        storage.document_plain_text(&page).expect("plain text"),
        format!("中文标题\n第一段 [[{target}]]")
    );
    assert_eq!(
        storage
            .extract_outline(&page)
            .expect("outline")
            .first()
            .map(|item| item.level),
        Some(2)
    );
    assert!(storage
        .search_pages("第一", 10, false)
        .expect("search")
        .iter()
        .any(|hit| hit.snippet.contains("<b>第一</b>")));
    assert_eq!(
        storage
            .list_backlinks(&target)
            .expect("backlinks")
            .first()
            .map(|item| item.source_doc_id.as_str()),
        Some(page.as_str())
    );
    let version = storage.create_revision(&page, "manual").expect("version");
    body.delete(0, body.len_unicode()).expect("delete");
    body.insert(0, "第二段").expect("insert");
    let after = editor.export(ExportMode::all_updates()).expect("encode");
    storage
        .apply_document_update(&page, "after", &after, "local")
        .expect("persist");
    let status = storage.vault_status().expect("status");
    storage
        .apply_document_update(&page, "after", &after, "local")
        .expect("retry");
    assert_eq!(storage.vault_status().expect("status"), status);
    let diff = storage.diff_revision(&page, &version).expect("diff");
    assert!(diff
        .iter()
        .any(|block| block.kind == DiffKind::Unchanged && block.text == "中文标题"));
    assert!(diff
        .iter()
        .any(|block| block.kind == DiffKind::Removed && block.text.starts_with("第一段")));
    assert!(diff
        .iter()
        .any(|block| block.kind == DiffKind::Added && block.text == "第二段"));
    storage.restore_revision(&page, &version).expect("restore");
    assert_eq!(
        storage.document_plain_text(&page).expect("restored"),
        format!("中文标题\n第一段 [[{target}]]")
    );
    assert!(storage
        .list_revisions(&page)
        .expect("history")
        .iter()
        .any(|item| item.reason == "pre_restore"));

    storage.soft_delete_page(&page, 1).expect("trash");
    let updated =
        LoroDoc::from_snapshot(&storage.load_document_state(&page).expect("state").snapshot)
            .expect("load");
    updated
        .get_text("content")
        .insert(0, "离线")
        .expect("update");
    storage
        .apply_document_update(
            &page,
            "offline-edit",
            &updated.export(ExportMode::all_updates()).expect("encode"),
            "local",
        )
        .expect("persist");
    assert!(storage
        .list_trash()
        .expect("trash contents")
        .iter()
        .any(|item| item.edited_after_delete));
    storage.restore_page(&page).expect("restore page");
    assert_eq!(storage.vault_status().expect("status").trash_count, 0);
}

#[test]
// AC-007-03
fn structured_outline_after_editor_snapshot_reload() {
    let storage = VaultStorage::open_in_memory().expect("vault");
    let page = storage.create_page(None, "页面").expect("page");
    let editor = LoroDoc::new();
    let root = editor.get_map("doc");
    root.insert("nodeName", "doc").expect("root");
    let blocks = root
        .insert_container("children", LoroList::new())
        .expect("blocks");
    let literal = blocks.push_container(LoroMap::new()).expect("paragraph");
    literal.insert("nodeName", "paragraph").expect("kind");
    literal
        .insert_container("children", LoroList::new())
        .expect("children")
        .push_container(LoroText::new())
        .expect("text")
        .insert(0, "# 字面量")
        .expect("literal line");

    let heading = blocks.push_container(LoroMap::new()).expect("heading");
    heading.insert("nodeName", "heading").expect("kind");
    heading
        .insert_container("attributes", LoroMap::new())
        .expect("attributes")
        .insert("level", 2_i64)
        .expect("level");
    heading
        .insert_container("children", LoroList::new())
        .expect("children")
        .push_container(LoroText::new())
        .expect("text")
        .insert(0, "啊大赛啊")
        .expect("title");
    blocks
        .push_container(LoroMap::new())
        .expect("list")
        .insert("nodeName", "bullet_list")
        .expect("kind");

    let bytes = editor.export(ExportMode::all_updates()).expect("bytes");
    storage
        .apply_document_update(&page, "local-edit", &bytes, "local")
        .expect("persist");
    let status = storage.vault_status().expect("status");
    let saved = storage.load_document_state(&page).expect("saved snapshot");
    let reopened = LoroDoc::from_snapshot(&saved.snapshot).expect("reopen");
    assert_eq!(editor.get_deep_value(), reopened.get_deep_value());
    let outline = storage.extract_outline(&page).expect("outline");
    let entries: Vec<_> = outline
        .iter()
        .map(|heading| (heading.level, heading.title.as_str()))
        .collect();
    assert_eq!(entries, vec![(2, "啊大赛啊")]);
    assert_eq!(storage.vault_status().expect("status after open"), status);
}

#[test]
// AC-007-05
fn ac_007_snapshot_verifies_sizes_and_restores_downloaded_pair() {
    let path = std::env::temp_dir().join(format!("lyo-f007-{}", ulid::Ulid::new()));
    let storage = VaultStorage::open_in_memory().expect("vault");
    let device = storage.vault_status().expect("status").device_id;
    storage.create_page(None, "持久化").expect("page");
    let snapshot = storage.create_local_snapshot(&path, 1).expect("snapshot");
    let mut sink = MemoryWebDav {
        corrupt_size: true,
        ..MemoryWebDav::default()
    };
    assert!(storage
        .upload_local_snapshot_atomic(&snapshot, "dev", &mut sink)
        .is_err());
    assert!(sink.moves.is_empty());
    assert_eq!(storage.vault_status().expect("status").last_backup_at, None);
    let mut sink = MemoryWebDav::default();
    storage
        .upload_local_snapshot_atomic(&snapshot, "dev", &mut sink)
        .expect("upload");
    let status = storage.vault_status().expect("status");
    assert_eq!(status.last_snapshot_at, Some(1));
    assert_eq!(status.device_id, device);
    assert!(status.last_backup_at.is_some());
    assert_eq!(
        sink.moves,
        [
            "/lyo/backup/devices/dev/lyo-1.db.sha256",
            "/lyo/backup/devices/dev/lyo-1.db.zst"
        ]
    );
    let downloads = path.join("download");
    fs::create_dir(&downloads).expect("download directory");
    for (name, bytes) in sink.files {
        let file = name.rsplit('/').next().expect("remote basename");
        fs::write(downloads.join(file), bytes).expect("download");
    }
    let restored = downloads.join("restored.db");
    lyo_core::restore_local_snapshot(&downloads.join("lyo-1.db.zst"), &restored)
        .expect("downloaded snapshot restores");
    let reopened = VaultStorage::open(&restored).expect("restored vault");
    assert_eq!(reopened.vault_status().expect("status").device_id, device);
    assert_eq!(reopened.list_tree().expect("pages").len(), 1);
    fs::remove_dir_all(path).expect("cleanup");
}
