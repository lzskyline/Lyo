#![allow(clippy::expect_used)]

use lyo_core::inbox::{SharedAttachmentInput, SharedContentInput, MAX_ATTACHMENT_BYTES};
use lyo_core::VaultStorage;
use std::fs;
use std::path::PathBuf;
use ulid::Ulid;

struct Sandbox(PathBuf);

impl Sandbox {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("lyo-f015-{}", Ulid::new()));
        fs::create_dir(&path).expect("sandbox");
        Self(path)
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn share() -> SharedContentInput {
    SharedContentInput {
        title: Some("离线分享".into()),
        text: Some("收藏正文\n\n下一行".into()),
        url: Some("https://sync.lyo.local/article".into()),
        attachments: Vec::new(),
    }
}

#[test]
fn ac_015_05_capture_projects_and_exports_shared_blocks() {
    let root = Sandbox::new();
    let vault = VaultStorage::open(&root.0.join("vault.db")).expect("vault");
    let blobs = root.0.join("blobs");
    let mut input = share();
    input.attachments.extend([
        SharedAttachmentInput {
            name: "图片.png".into(),
            mime: "image/png".into(),
            bytes: b"image bytes".to_vec(),
        },
        SharedAttachmentInput {
            name: "CON.pdf".into(),
            mime: "application/pdf".into(),
            bytes: b"attachment bytes".to_vec(),
        },
    ]);
    let result = vault
        .capture_shared_to_inbox(&blobs, &input)
        .expect("capture");
    assert_eq!(result.title, "离线分享");
    assert_eq!(result.imported_blobs, 2);
    let pages = vault.list_tree().expect("tree");
    assert_eq!(pages.len(), 2);
    assert!(pages.iter().any(|page| page.doc_id == result.inbox_id
        && page.title == "收集箱"
        && page.parent_id.is_none()));
    assert!(pages.iter().any(|page| page.doc_id == result.doc_id
        && page.parent_id.as_deref() == Some(result.inbox_id.as_str())));
    assert!(vault
        .search_pages("收藏正文", 4, false)
        .expect("search")
        .iter()
        .any(|hit| hit.doc_id == result.doc_id));
    assert!(vault
        .list_doc_chunks(&result.doc_id)
        .expect("chunks")
        .iter()
        .any(|chunk| chunk.text.contains("下一行")));
    let exported = vault
        .export_page_markdown(&result.doc_id, &root.0.join("md"), &blobs)
        .expect("export");
    assert_eq!(exported.exported_assets, 2);
    let output = exported.output_files.first().expect("markdown path");
    let markdown = fs::read_to_string(output).expect("markdown");
    assert!(markdown.contains("收藏正文\n\n下一行"));
    assert!(
        markdown.contains("](https://sync.lyo.local/article)"),
        "{markdown}"
    );
    assert!(markdown.contains("![图片\\.png]"), "{markdown}");
    assert!(markdown.contains("[\\_CON\\.pdf]"), "{markdown}");

    let second = vault
        .capture_shared_to_inbox(&blobs, &input)
        .expect("second capture");
    assert_eq!(second.inbox_id, result.inbox_id);
    assert_ne!(second.doc_id, result.doc_id);
    assert_eq!(vault.list_tree().expect("tree").len(), 3);
}

#[test]
fn ac_015_05_oversized_share_leaves_no_cas_or_database_records() {
    let root = Sandbox::new();
    let vault = VaultStorage::open(&root.0.join("vault.db")).expect("vault");
    let mut input = share();
    input.attachments.extend([
        SharedAttachmentInput {
            name: "valid.txt".into(),
            mime: "text/plain".into(),
            bytes: b"valid".to_vec(),
        },
        SharedAttachmentInput {
            name: "oversized.txt".into(),
            mime: "text/plain".into(),
            bytes: vec![0; MAX_ATTACHMENT_BYTES + 1],
        },
    ]);
    let blobs = root.0.join("blobs");
    assert!(vault.capture_shared_to_inbox(&blobs, &input).is_err());
    assert!(!blobs.exists());
    assert!(vault.list_tree().expect("tree").is_empty());
    assert!(vault
        .search_pages("收藏正文", 4, false)
        .expect("search")
        .is_empty());
}

#[test]
fn ac_015_05_retries_reuse_id_and_serialize_inbox_creation() {
    let root = Sandbox::new();
    let db = root.0.join("vault.db");
    let blobs = root.0.join("blobs");
    let vault = VaultStorage::open(&db).expect("vault");
    let connections = [1, 1, 2].map(|id| (id, VaultStorage::open(&db).expect("concurrent vault")));
    let results = std::thread::scope(|scope| {
        let mut workers = Vec::new();
        for (id, vault) in connections {
            let blobs = &blobs;
            workers.push(scope.spawn(move || {
                vault
                    .capture_shared_to_inbox_with_id(blobs, &share(), id)
                    .expect("capture")
            }));
        }
        workers
            .into_iter()
            .map(|thread| thread.join().expect("worker"))
            .collect::<Vec<_>>()
    });
    assert!(results.windows(2).all(|pair| matches!(pair,
        [first, second] if first.inbox_id == second.inbox_id)));
    assert_eq!(vault.list_tree().expect("tree").len(), 3);
}
