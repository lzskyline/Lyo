#![allow(clippy::expect_used)]

mod support;

use loro::LoroDoc;
use lyo_core::projection::{extract_document_ast, DocumentNode};
use lyo_core::{CoreError, VaultStorage};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use support::perf_budget;
use zip::write::SimpleFileOptions;

struct Workspace(PathBuf);

impl Workspace {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("lyo-f010-{}", ulid::Ulid::new()));
        fs::create_dir(&path).expect("workspace");
        Self(path)
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn fixture(export: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures/import/wolai")
        .join(export)
}

fn document(vault: &VaultStorage, id: &str) -> DocumentNode {
    let snapshot = vault.load_document_state(id).expect("snapshot").snapshot;
    extract_document_ast(&LoroDoc::from_snapshot(&snapshot).expect("Loro AST"))
}

fn children(node: &DocumentNode) -> Vec<&DocumentNode> {
    let mut result = vec![node];
    for child in &node.children {
        result.extend(children(child));
    }
    result
}

fn block<'a>(nodes: &[&'a DocumentNode], kind: &str) -> &'a DocumentNode {
    nodes
        .iter()
        .copied()
        .find(|node| node.kind == kind)
        .expect(kind)
}

fn member<'a>(
    nodes: &[&'a DocumentNode],
    kind: &str,
    attr: &str,
    value: Value,
) -> &'a DocumentNode {
    nodes
        .iter()
        .copied()
        .find(|node| node.kind == kind && node.attrs.get(attr) == Some(&value))
        .expect(kind)
}

fn zip_dir(zip: &mut zip::ZipWriter<File>, root: &Path, path: &Path) {
    for entry in fs::read_dir(path).expect("directory") {
        let path = entry.expect("entry").path();
        if path.is_dir() {
            zip_dir(zip, root, &path);
        } else {
            let name = path
                .strip_prefix(root)
                .expect("relative path")
                .to_str()
                .expect("UTF-8");
            zip.start_file(name, SimpleFileOptions::default())
                .expect("zip entry");
            zip.write_all(&fs::read(path).expect("read fixture"))
                .expect("write zip");
        }
    }
}

#[test]
// AC-010-01
fn structured_wolai_blocks_preserve_tree_rich_content_and_assets() {
    let workspace = Workspace::new();
    let vault = VaultStorage::open_in_memory().expect("vault");
    let source = fixture("blocks-export");
    let blobs = workspace.path("blobs");
    let imported = vault
        .import_wolai_path(&source, None, &blobs)
        .expect("structured import");
    assert_eq!(imported.imported_pages, 2);
    assert_eq!(imported.imported_blobs, 2);
    assert_eq!(imported.warnings.len(), 1);
    assert!(imported.skipped_files.is_empty());
    let tree = vault.list_tree().expect("tree");
    let parent = tree
        .iter()
        .find(|page| page.title == "合成空间")
        .expect("parent");
    let child = tree
        .iter()
        .find(|page| page.title == "合成子页")
        .expect("child");
    assert_eq!(child.parent_id.as_deref(), Some(parent.doc_id.as_str()));
    assert_eq!(imported.created_doc_ids.first(), Some(&parent.doc_id));
    let doc = document(&vault, &parent.doc_id);
    let nodes = children(&doc);
    for kind in [
        "heading",
        "paragraph",
        "bullet_list",
        "ordered_list",
        "task_list",
        "blockquote",
        "callout",
        "toggle",
        "code_block",
        "diagram",
        "horizontal_rule",
        "image",
        "file_attachment",
        "table",
        "math_block",
        "unknown_block",
    ] {
        block(&nodes, kind);
    }
    assert_eq!(block(&nodes, "heading").attrs.get("level"), Some(&json!(4)));
    assert_eq!(
        block(&nodes, "ordered_list").attrs.get("order"),
        Some(&json!(3))
    );
    assert_eq!(
        block(&nodes, "task_item").attrs.get("checked"),
        Some(&json!(true))
    );
    assert_eq!(
        block(&nodes, "toggle").attrs.get("summary"),
        Some(&json!("合成折叠"))
    );
    assert_eq!(
        block(&nodes, "callout").attrs.get("tone"),
        Some(&json!("blue"))
    );
    member(&nodes, "diagram", "engine", json!("mermaid"));
    member(&nodes, "diagram", "engine", json!("plantuml"));
    member(&nodes, "table_header", "colspan", json!(2));
    let cell = member(&nodes, "table_cell", "rowspan", json!(2));
    assert_eq!(cell.attrs.get("background"), Some(&json!("green")));
    assert!(nodes.iter().any(|node| node.text == "分栏正文"));
    let unknown = member(&nodes, "unknown_block", "original_type", json!("database"));
    let raw: Value = serde_json::from_str(
        unknown
            .attrs
            .get("raw")
            .and_then(Value::as_str)
            .expect("raw"),
    )
    .expect("JSON");
    let manifest: Value =
        serde_json::from_slice(&fs::read(source.join("wolai-blocks.json")).expect("fixture"))
            .expect("JSON");
    assert_eq!(
        Some(&raw),
        manifest
            .get("blocks")
            .and_then(Value::as_array)
            .expect("blocks")
            .iter()
            .find(|item| item.get("type") == Some(&json!("database")))
    );
    for mark in [
        "bold",
        "italic",
        "underline",
        "strike",
        "code",
        "link",
        "text_color",
        "bg_color",
        "math_inline",
    ] {
        assert!(
            nodes.iter().any(|node| node.marks.contains_key(mark)),
            "{mark}"
        );
    }
    for label in ["子页", "下级正文"] {
        let node = nodes
            .iter()
            .find(|node| node.text == label)
            .expect("mention");
        assert_eq!(
            node.marks
                .get("page_mention")
                .and_then(|mark| mark.get("page_id")),
            Some(&json!(child.doc_id))
        );
    }
    assert!(vault
        .list_backlinks(&child.doc_id)
        .expect("backlinks")
        .iter()
        .all(|link| link.source_doc_id == parent.doc_id));
    assert!(!vault
        .list_backlinks(&child.doc_id)
        .expect("backlinks")
        .is_empty());
    let image = block(&nodes, "image")
        .attrs
        .get("src")
        .and_then(Value::as_str)
        .and_then(|src| src.strip_prefix("cas:"))
        .expect("image CAS");
    assert_eq!(
        vault.get_blob(&blobs, image).expect("image"),
        fs::read(source.join("media/sample.svg")).expect("fixture")
    );
    let file = block(&nodes, "file_attachment")
        .attrs
        .get("id")
        .and_then(Value::as_str)
        .expect("file CAS");
    assert_eq!(
        vault.get_blob(&blobs, file).expect("file"),
        fs::read(source.join("media/sample.txt")).expect("fixture")
    );

    let zip_path = workspace.path("structured.zip");
    let mut zip = zip::ZipWriter::new(File::create(&zip_path).expect("archive"));
    zip_dir(&mut zip, &source, &source);
    zip.finish().expect("finish archive");
    assert_eq!(
        vault
            .import_wolai_path(&zip_path, None, &blobs)
            .expect("structured ZIP")
            .created_doc_ids,
        imported.created_doc_ids
    );
    assert_eq!(
        vault
            .import_wolai_path(&source.join("wolai-blocks.json"), None, &blobs)
            .expect("structured JSON")
            .created_doc_ids,
        imported.created_doc_ids
    );
}

#[test]
// AC-010-02
fn official_export_preserves_html_and_markdown_from_directory_and_zip() {
    let workspace = Workspace::new();
    let source = fixture("markdown-export");
    let zip_path = workspace.path("official.zip");
    let mut zip = zip::ZipWriter::new(File::create(&zip_path).expect("archive"));
    zip_dir(&mut zip, &source, &source);
    zip.finish().expect("finish archive");
    let vault = VaultStorage::open_in_memory().expect("vault");
    let blobs = workspace.path("blobs");
    let mut previous_ids = None;
    for export in [&source, &zip_path] {
        let report = vault
            .import_wolai_path(export, None, &blobs)
            .expect("official import");
        assert_eq!(report.imported_pages, 3);
        assert_eq!(report.imported_blobs, 2);
        assert!(report.skipped_files.is_empty());
        assert_eq!(report.warnings.len(), 1);
        assert!(report
            .warnings
            .iter()
            .any(|warning| warning.contains("远程图片")));
        if let Some(ids) = previous_ids.replace(report.created_doc_ids.clone()) {
            assert_eq!(ids, report.created_doc_ids);
        }
        let tree = vault.list_tree().expect("tree");
        assert_eq!(tree.len(), 3);
        let md = tree
            .iter()
            .find(|entry| entry.title == "架构文档")
            .expect("markdown");
        let html = tree
            .iter()
            .find(|entry| entry.title == "示例页面")
            .expect("html");
        let child = tree
            .iter()
            .find(|entry| entry.title == "合成子页")
            .expect("nested");
        assert_eq!(child.parent_id.as_deref(), Some(md.doc_id.as_str()));
        let doc = document(&vault, &html.doc_id);
        let nodes = children(&doc);
        member(&nodes, "table_header", "colspan", json!(2));
        let cell = member(&nodes, "table_cell", "rowspan", json!(2));
        assert_eq!(cell.attrs.get("background"), Some(&json!("green")));
        member(&nodes, "callout", "tone", json!("red"));
        member(&nodes, "toggle", "summary", json!("自定义折叠"));
        member(&nodes, "toggle", "summary", json!("标准折叠"));
        member(&nodes, "task_item", "checked", json!(true));
        member(&nodes, "diagram", "engine", json!("mermaid"));
        assert!(nodes
            .iter()
            .any(|node| node.marks.get("text_color") == Some(&json!({"color":"blue"}))));
        assert!(nodes
            .iter()
            .any(|node| node.marks.get("bg_color") == Some(&json!({"color":"yellow"}))));
        block(&nodes, "image");
        let doc = document(&vault, &md.doc_id);
        let nodes = children(&doc);
        for (label, id) in [
            ("打开合成网页", &html.doc_id),
            ("相对子页", &child.doc_id),
            ("相对网页", &html.doc_id),
        ] {
            let inline = nodes.iter().find(|node| node.text == label).expect("label");
            assert_eq!(
                inline
                    .marks
                    .get("page_mention")
                    .and_then(|mark| mark.get("page_id")),
                Some(&json!(id))
            );
        }
        block(&nodes, "file_attachment");
        let remote = member(&nodes, "unknown_block", "original_type", json!("image"));
        assert!(remote
            .attrs
            .get("raw")
            .and_then(Value::as_str)
            .expect("raw")
            .contains("https://example.invalid/remote.png"));
    }
}

#[test]
// AC-010-02
fn invalid_import_paths_and_limits_leave_the_existing_vault_unchanged() {
    let workspace = Workspace::new();
    let vault = VaultStorage::open_in_memory().expect("vault");
    let blobs = workspace.path("blobs");
    let page = vault.create_page(None, "既有页面").expect("page");
    let before = vault.list_tree().expect("tree");
    for entry in [
        "../outside.md",
        "%2e%2e/outside.md",
        "%252e%252e/outside.md",
    ] {
        let archive = workspace.path("invalid.zip");
        let mut zip = zip::ZipWriter::new(File::create(&archive).expect("archive"));
        zip.start_file(entry, SimpleFileOptions::default())
            .expect("entry");
        zip.write_all(b"# invalid").expect("contents");
        zip.finish().expect("zip");
        assert!(matches!(
            vault.import_wolai_path(&archive, None, &blobs),
            Err(CoreError::InvalidInput(_))
        ));
    }
    let source = workspace.path("source");
    fs::create_dir(&source).expect("source");
    fs::write(source.join("A.md"), b"# valid").expect("fixture");
    fs::write(source.join("B.md"), b"![bad](%2e%2e/outside.svg)").expect("fixture");
    assert!(matches!(
        vault.import_wolai_path(&source, None, &blobs),
        Err(CoreError::InvalidInput(_))
    ));
    fs::remove_file(source.join("B.md")).expect("remove test input");
    let oversized = File::create(source.join("large.bin")).expect("file");
    oversized.set_len(64 * 1024 * 1024 + 1).expect("size");
    assert!(matches!(
        vault.import_wolai_path(&source, None, &blobs),
        Err(CoreError::InvalidInput(_))
    ));
    fs::remove_file(source.join("large.bin")).expect("remove test input");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(source.join("A.md"), source.join("linked.md")).expect("symlink");
        assert!(matches!(
            vault.import_wolai_path(&source, None, &blobs),
            Err(CoreError::InvalidInput(_))
        ));
    }
    assert_eq!(vault.list_tree().expect("tree").len(), before.len());
    assert_eq!(
        vault
            .list_tree()
            .expect("tree")
            .first()
            .expect("page")
            .doc_id,
        page
    );
    assert!(vault.list_revisions(&page).expect("revisions").is_empty());
}

#[cfg(unix)]
#[cfg(test)]
#[test]
// AC-014-03
fn ac_014_03_accepts_attachments_when_the_import_root_is_a_symlink() {
    use std::os::unix::fs::symlink;
    let workspace = Workspace::new();
    let real = workspace.path("real-root");
    let linked = workspace.path("linked-root");
    fs::create_dir_all(real.join("assets")).expect("root");
    fs::write(real.join("note.md"), "# 页面\n\n[附件](assets/file.txt)").expect("markdown");
    fs::write(real.join("assets/file.txt"), b"attachment").expect("attachment");
    symlink(&real, &linked).expect("symlink root");
    let vault = VaultStorage::open_in_memory().expect("vault");
    let report = vault
        .import_markdown_path(&linked.join("note.md"), None, &workspace.path("blobs"))
        .expect("symlinked root import");
    assert_eq!(report.imported_blobs, 1);
}

#[test]
// AC-010-03
fn reimport_uses_persisted_identity_updates_tree_and_protects_previous_content() {
    let workspace = Workspace::new();
    let db = workspace.path("vault.db");
    let blobs = workspace.path("blobs");
    let source = workspace.path("update.json");
    let first = json!([
        {"id":"root","type":"page","attributes":{"title":"更新前页面"},"sub_nodes":["note","child"]},
        {"id":"note","type":"text","page_id":"root","attributes":{"text":[["原始文本",[["bi","child"]]]]}},
        {"id":"child","type":"page","parent_id":"root","attributes":{"title":"合成子页"}}
    ]);
    fs::write(&source, first.to_string()).expect("array input");
    let vault = VaultStorage::open(&db).expect("vault");
    let target = vault.create_page(None, "目标文件夹").expect("target");
    let initial = vault
        .import_wolai_path(&source, None, &blobs)
        .expect("first import");
    let root = initial.created_doc_ids.first().expect("first page").clone();
    let child = initial.created_doc_ids.last().expect("child").clone();
    drop(vault);
    let mut vault = VaultStorage::open(&db).expect("reopen vault");
    assert_eq!(
        vault
            .import_wolai_path(&source, None, &blobs)
            .expect("repeat import")
            .created_doc_ids,
        initial.created_doc_ids
    );
    let updated = json!({
        "root":{"type":"page","attributes":{"title":"重命名页面"},"sub_nodes":["note"], "parent_id":"child"},
        "note":{"type":"text","page_id":"root","attributes":{"text":[["增量迁移检索",[["bi","child"]]]]}},
        "child":{"type":"page","attributes":{"title":"合成子页"}}
    });
    fs::write(&source, updated.to_string()).expect("map input");
    let report = vault
        .import_wolai_path(&source, Some(&target), &blobs)
        .expect("incremental import");
    assert_eq!(report.created_doc_ids, vec![child.clone(), root.clone()]);
    let tree = vault.list_tree().expect("tree");
    assert_eq!(tree.len(), 3);
    let moved = tree
        .iter()
        .find(|page| page.doc_id == root)
        .expect("existing page");
    assert_eq!(moved.title, "重命名页面");
    assert_eq!(moved.parent_id.as_deref(), Some(child.as_str()));
    assert_eq!(
        tree.iter()
            .find(|page| page.doc_id == child)
            .expect("child")
            .parent_id
            .as_deref(),
        Some(target.as_str())
    );
    let revisions = vault.list_revisions(&root).expect("history");
    assert_eq!(revisions.len(), 2);
    let revision = revisions.first().expect("prior version");
    assert_eq!(revision.reason, "pre_import");
    assert_eq!(revision.title, "更新前页面");
    assert!(vault
        .diff_revision(&root, &revision.rev_id)
        .expect("diff")
        .iter()
        .any(|line| line.text.contains("原始文本")));
    let search = |vault: &VaultStorage| {
        vault
            .search_pages("增量迁移检索", 10, false)
            .expect("search")
    };
    assert!(search(&vault).iter().any(|hit| hit.doc_id == root));
    assert!(vault
        .list_backlinks(&child)
        .expect("backlinks")
        .iter()
        .any(|link| link.source_doc_id == root));
    vault.rebuild_projections().expect("rebuild");
    assert!(search(&vault).iter().any(|hit| hit.doc_id == root));
    assert!(vault
        .list_backlinks(&child)
        .expect("backlinks")
        .iter()
        .any(|link| link.source_doc_id == root));
    let conn = rusqlite::Connection::open(&db).expect("read database");
    let mapped: String = conn
        .query_row(
            "SELECT CAST(value AS TEXT) FROM meta WHERE key='import:wolai:root'",
            [],
            |row| row.get(0),
        )
        .expect("mapping");
    assert_eq!(mapped, root);
    let chunk_count: u32 = conn
        .query_row(
            "SELECT COUNT(*) FROM chunks WHERE doc_id=?1",
            [&root],
            |row| row.get(0),
        )
        .expect("chunks");
    assert!(chunk_count > 0);
    vault.soft_delete_page(&root, 1).expect("trash");
    let recovered = vault
        .import_wolai_path(&source, Some(&target), &blobs)
        .expect("reimport from trash");
    assert_eq!(recovered.created_doc_ids.last(), Some(&root));
    assert!(vault.list_trash().expect("trash").is_empty());
    vault.soft_delete_page(&root, 1).expect("trash");
    assert_eq!(
        vault.purge_expired_trash(2, 0).expect("purge"),
        vec![root.clone()]
    );
    let recreated = vault
        .import_wolai_path(&source, Some(&target), &blobs)
        .expect("recreate");
    assert_eq!(recreated.created_doc_ids.first(), Some(&child));
    assert_ne!(recreated.created_doc_ids.last(), Some(&root));
    assert_eq!(vault.list_tree().expect("tree").len(), 3);
    let mapped: String = conn
        .query_row(
            "SELECT CAST(value AS TEXT) FROM meta WHERE key='import:wolai:root'",
            [],
            |row| row.get(0),
        )
        .expect("replacement mapping");
    assert_eq!(recreated.created_doc_ids.last(), Some(&mapped));
}

#[test]
// AC-010-02, AC-010-03
fn html_and_path_identities_survive_repeat_imports_without_network_access() {
    let workspace = Workspace::new();
    let vault = VaultStorage::open_in_memory().expect("vault");
    let source = workspace.path("export");
    fs::create_dir(&source).expect("export");
    let listener =
        std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).expect("spy socket");
    listener.set_nonblocking(true).expect("nonblocking");
    let url = format!(
        "http://{}/image.svg",
        listener.local_addr().expect("address")
    );
    fs::write(
        source.join("合成网页.html"),
        format!(
            r#"<article data-block-id="synthetic-html"><h1>合成</h1><img src="{url}"></article>"#
        ),
    )
    .expect("html");
    fs::write(
        source.join("无后缀.md"),
        "[打开](https://www.wolai.com/synthetic-html)",
    )
    .expect("markdown");
    let blobs = workspace.path("blobs");
    let first = vault
        .import_wolai_path(&source, None, &blobs)
        .expect("first");
    fs::rename(source.join("合成网页.html"), source.join("重命名网页.html")).expect("rename HTML");
    let repeat = vault
        .import_wolai_path(&source, None, &blobs)
        .expect("repeat");
    assert_eq!(first.created_doc_ids.len(), repeat.created_doc_ids.len());
    assert!(first
        .created_doc_ids
        .iter()
        .all(|id| repeat.created_doc_ids.contains(id)));
    assert_eq!(repeat.imported_pages, 2);
    assert_eq!(repeat.imported_blobs, 0);
    assert!(repeat
        .warnings
        .iter()
        .any(|warning| warning.contains("远程图片")));
    let tree = vault.list_tree().expect("tree");
    let target = tree
        .iter()
        .find(|page| page.title == "重命名网页")
        .expect("named by file");
    assert_eq!(vault.list_backlinks(&target.doc_id).expect("link").len(), 1);
    assert!(
        matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock)
    );
}

#[test]
// AC-010-03
fn imports_one_hundred_synthetic_pages_within_the_spec_budget() {
    let budget_secs = perf_budget(1.0);
    let workspace = Workspace::new();
    let source = workspace.path("source.json");
    let vault = VaultStorage::open(&workspace.path("vault.db")).expect("vault");
    let blocks: Vec<_> = (0..100).flat_map(|index| {
        let page = format!("page-{index}");
        let text = format!("text-{index}");
        [
            json!({"id": page, "type":"page", "attributes":{"title":format!("合成页面 {index}")}}),
            json!({"id": text, "type":"text", "page_id":page, "attributes":{"text":"合成正文用于测试迁移和索引性能。"}}),
        ]
    }).collect();
    fs::write(&source, serde_json::to_vec(&blocks).expect("JSON")).expect("fixture");
    let started = std::time::Instant::now();
    let report = vault
        .import_wolai_path(&source, None, &workspace.path("blobs"))
        .expect("import");
    let elapsed = started.elapsed();
    println!(
        "metric wolai_100_page_import_ms={:.3}",
        elapsed.as_secs_f64() * 1000.0
    );
    assert_eq!(report.imported_pages, 100);
    assert!(
        elapsed.as_secs_f64() < budget_secs,
        "import took {elapsed:?}, expected under {budget_secs:.3} s"
    );
}
