#![allow(clippy::expect_used)]

use loro::ExportMode;
use lyo_core::projection::{build_document_ast, DocumentNode};
use lyo_core::{CoreError, VaultStorage};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

fn temp_dir(label: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("lyo-f009-{label}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&path);
    fs::create_dir_all(&path).expect("temp dir");
    path
}

#[test]
// AC-009-01
fn ac_009_01_markdown_export_report_is_structured() {
    let vault = VaultStorage::open_in_memory().expect("vault");
    let page = vault.create_page(None, "Export").expect("page");
    let root = temp_dir("export");
    let report = vault
        .export_page_markdown(&page, &root, &root.join("blobs"))
        .expect("export");
    assert_eq!(report.exported_pages, 1);
    assert_eq!(report.output_files.len(), 1);
}

#[test]
// AC-009-02
fn ac_009_02_pdf_export_is_a_pdf() {
    let vault = VaultStorage::open_in_memory().expect("vault");
    let page = vault.create_page(None, "PDF").expect("page");
    let root = temp_dir("pdf");
    let (bytes, summary) = vault
        .export_page_pdf_bytes(&page, &root.join("blobs"), "default")
        .expect("pdf");
    assert!(bytes.starts_with(b"%PDF-"));
    assert_eq!(summary.bytes_written, bytes.len());
}

#[test]
// AC-009-03
fn ac_009_03_markdown_import_creates_page() {
    let vault = VaultStorage::open_in_memory().expect("vault");
    let root = temp_dir("import");
    let source = root.join("note.md");
    fs::write(&source, "# 标题\n\n正文").expect("markdown");
    let report = vault
        .import_markdown_path(&source, None, &root.join("blobs"))
        .expect("import");
    assert_eq!(report.imported_pages, 1);
    assert_eq!(vault.list_tree().expect("tree").len(), 1);
}

#[test]
// AC-009-04
fn ac_009_04_ipc_surface_is_generated() {
    assert!(
        include_str!("../../../packages/bindings/src/generated/bindings.ts")
            .contains("exportMarkdown")
    );
    assert!(
        include_str!("../../../packages/bindings/src/generated/bindings.ts")
            .contains("importMarkdown")
    );
}

#[test]
// AC-045-03
fn ac_045_03_math_inline_exports_prefer_text_for_markdown_and_typst() {
    fn export_with_text(text: &str, root: &Path) -> (String, Vec<u8>) {
        let vault = VaultStorage::open_in_memory().expect("vault");
        let page = vault.create_page(None, "Formula").expect("page");
        let mut marks = BTreeMap::new();
        marks.insert(String::from("math_inline"), json!({"source": "E = mc^2"}));
        let document = DocumentNode {
            kind: String::from("doc"),
            attrs: serde_json::Map::new(),
            children: vec![DocumentNode {
                kind: String::from("paragraph"),
                attrs: serde_json::Map::new(),
                children: vec![DocumentNode {
                    kind: String::from("text"),
                    attrs: serde_json::Map::new(),
                    children: Vec::new(),
                    text: text.to_owned(),
                    marks,
                }],
                text: String::new(),
                marks: BTreeMap::new(),
            }],
            text: String::new(),
            marks: BTreeMap::new(),
        };
        let update = build_document_ast(&document)
            .expect("build document")
            .export(ExportMode::all_updates())
            .expect("export update");
        vault
            .apply_document_update(&page, "math-inline-export", &update, "local")
            .expect("apply update");
        let markdown_dir = root.join(text.replace('^', "-"));
        fs::create_dir_all(&markdown_dir).expect("markdown dir");
        vault
            .export_page_markdown(&page, &markdown_dir, &markdown_dir.join("blobs"))
            .expect("markdown export");
        let markdown = fs::read_to_string(markdown_dir.join("Formula.md")).expect("markdown");
        let (pdf, _) = vault
            .export_page_pdf_bytes(&page, &markdown_dir.join("blobs"), "light")
            .expect("typst export");
        (markdown, pdf)
    }

    let root = temp_dir("math-inline-export");
    let (markdown, current_pdf) = export_with_text("E = mc^3", &root);
    let (_, stale_pdf) = export_with_text("E = mc^2", &root);
    assert!(markdown.contains("$E = mc^3$"), "{markdown}");
    assert_ne!(current_pdf, stale_pdf);
}

#[test]
fn rich_markdown_round_trips_tables_marks_and_attachments() {
    let vault = VaultStorage::open_in_memory().expect("vault");
    let root = temp_dir("rich");
    let source = root.join("in");
    fs::create_dir_all(source.join("Notes")).expect("subdirectory");
    fs::write(source.join("Notes.md"), "# 子页面索引").expect("parent");
    fs::write(source.join("Notes/Child.md"), "子页面").expect("child");
    fs::write(source.join("image.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\"><rect width=\"10\" height=\"10\"/></svg>").expect("image");
    fs::write(source.join("attachment.txt"), "附件原文").expect("attachment");
    fs::write(source.join("Rich.md"), r#"
# Rich 文档

**bold** *italic* ~~strike~~ <u>underline</u> <span data-text-color="red">red</span> <span data-bg-color="green">green</span> `inline` [link](https://example.com "Title") [child](Notes/Child.md#chapter) $x+y$  
hard break

7. ordered
8. continued

- [x] done
- [ ] pending

> [!WARNING]
> 提示内容

<details open><summary>展开 &amp; 阅读</summary>

**正文**

</details>

| Header | Other |
| --- | --- |
| one | two |

<table><tr><th colspan="2">共同表头</th></tr><tr><td rowspan="2" data-background="blue"><p>先</p><p>后</p></td><td>甲</td></tr><tr><td>乙</td></tr></table>

```mermaid
graph TD
```

$$
x^2
$$

<!-- lyo:unknown_block original_type="future" raw="{&quot;value&quot;:&quot;&gt;&#45;&#45;&quot;}" -->

![示意图](image.svg)

[附件](attachment.txt)
"#).expect("Markdown");
    let blobs = root.join("blobs");
    let imported = vault
        .import_markdown_path(&source, None, &blobs)
        .expect("import");
    assert_eq!(imported.imported_pages, 3);
    assert_eq!(imported.imported_blobs, 2);
    assert!(imported.skipped_files.is_empty());
    let out = root.join("out");
    let exported = vault
        .export_subtree_markdown(None, &out, &blobs)
        .expect("export");
    assert_eq!(exported.exported_pages, 3);
    assert_eq!(exported.exported_assets, 2);
    assert!(out.join("Notes/Child.md").is_file());
    let markdown = fs::read_to_string(out.join("Rich.md")).expect("exported Markdown");
    for fragment in [
        "**bold** *italic* ~~strike~~ <u>underline</u>",
        "<span data-text-color=\"red\">red</span>",
        "<span data-bg-color=\"green\">green</span>",
        "`inline` [link](https://example.com \"Title\") [[child#chapter]] $x+y$  \n",
        "7. ordered\n8. continued",
        "- [x] done\n- [ ] pending",
        "> [!WARNING]\n> 提示内容",
        "<details open=\"open\"><summary>展开 &amp; 阅读</summary>\n\n**正文**",
        "| Header | Other |\n| --- | --- |\n| one | two |",
        "<th colspan=\"2\" rowspan=\"1\">",
        "<td colspan=\"1\" rowspan=\"2\" data-background=\"blue\">",
        "```mermaid\ngraph TD\n```",
        "$$\nx^2\n$$",
        "<!-- lyo:unknown_block original_type=\"future\"",
        "![示意图](assets/",
        "[附件](assets/",
    ] {
        assert!(
            markdown.contains(fragment),
            "missing {fragment:?} in {markdown}"
        );
    }
    let rich = vault
        .list_tree()
        .expect("tree")
        .into_iter()
        .find(|page| page.title == "Rich")
        .expect("page");
    let (_, pdf) = vault
        .export_page_pdf_bytes(&rich.doc_id, &blobs, "light")
        .expect("rich PDF");
    assert_eq!(pdf.embedded_diagrams, 0);
    assert_eq!(pdf.embedded_images, 1);
}

#[test]
fn pdf_embeds_only_decodable_local_assets_and_treats_source_as_data() {
    let vault = VaultStorage::open_in_memory().expect("vault");
    let root = temp_dir("assets");
    let source = root.join("图表.md");
    let graph = "graph TD; A-->B";
    let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="30" height="15"><rect width="30" height="15"/></svg>"#;
    fs::write(root.join("valid.svg"), svg).expect("image");
    fs::write(root.join("invalid.png"), b"not an image").expect("invalid image");
    fs::write(&source, format!("# 中文标题\n\n#panic(\"inject\")\n\n```mermaid\n{graph}\n```\n\n```plantuml\n#panic(\"fallback\")\n```\n\n![图片](valid.svg)\n\n![损坏](invalid.png)")).expect("source");
    let key = format!(
        "{:x}",
        Sha256::digest(format!("mermaid|12.4.0|default|system|{graph}"))
    );
    vault
        .put_diagram_svg(&key, "mermaid", svg)
        .expect("cached diagram");
    let blobs = root.join("blobs");
    let imported = vault
        .import_markdown_path(&source, None, &blobs)
        .expect("import");
    let page = imported.created_doc_ids.first().expect("created page");
    let (bytes, report) = vault
        .export_page_pdf_bytes(page, &blobs, "dark")
        .expect("PDF");
    assert_eq!(report.embedded_diagrams, 1);
    assert_eq!(report.embedded_images, 1);
    assert_eq!(report.bytes_written, bytes.len());
    assert!(bytes
        .windows(b"/Outlines".len())
        .any(|part| part == b"/Outlines"));
}

#[test]
fn import_rejects_encoded_parent_paths_and_protects_overwrites() {
    let vault = VaultStorage::open_in_memory().expect("vault");
    let root = temp_dir("paths");
    let source = root.join("Note.md");
    let blobs = root.join("blobs");
    let parent = vault.create_page(None, "Parent").expect("parent");
    let previous = vault
        .create_page(Some(&parent), "Note")
        .expect("existing note");
    fs::write(&source, "![outside](%2e%2e/secret.png)").expect("source");
    let failure = vault.import_markdown_path(&source, Some(&parent), &blobs);
    assert!(matches!(failure, Err(CoreError::InvalidInput(_))));
    assert!(vault
        .list_revisions(&previous)
        .expect("revisions")
        .is_empty());
    fs::write(&source, "新正文").expect("source");
    vault
        .import_markdown_path(&source, Some(&parent), &blobs)
        .expect("import");
    for id in [previous, parent] {
        assert!(vault
            .list_revisions(&id)
            .expect("revisions")
            .iter()
            .any(|rev| rev.reason == "pre_import"));
    }
}

#[test]
fn zip_import_resolves_nested_assets_and_rejects_parent_entries() {
    use zip::{write::SimpleFileOptions, ZipWriter};

    let vault = VaultStorage::open_in_memory().expect("vault");
    let root = temp_dir("zip");
    let source = root.join("notes.zip");
    let blobs = root.join("blobs");
    let mut zip = ZipWriter::new(fs::File::create(&source).expect("ZIP file"));
    for (path, text) in [
        ("Folder/Note.md", "[附件](assets/source.txt)"),
        ("Folder/assets/source.txt", "附件原文"),
    ] {
        zip.start_file(path, SimpleFileOptions::default())
            .expect("ZIP entry");
        zip.write_all(text.as_bytes()).expect("ZIP contents");
    }
    zip.finish().expect("ZIP");

    let report = vault
        .import_markdown_path(&source, None, &blobs)
        .expect("nested ZIP");
    assert_eq!(report.imported_pages, 1);
    assert_eq!(report.imported_blobs, 1);
    let hash = format!("{:x}", Sha256::digest("附件原文"));
    assert_eq!(
        vault.get_blob(&blobs, &hash).expect("blob"),
        "附件原文".as_bytes()
    );

    let unsafe_zip = root.join("unsafe.zip");
    let mut zip = ZipWriter::new(fs::File::create(&unsafe_zip).expect("ZIP file"));
    zip.start_file("../outside.md", SimpleFileOptions::default())
        .expect("ZIP entry");
    zip.write_all(b"outside").expect("ZIP contents");
    zip.finish().expect("ZIP");
    assert!(matches!(
        vault.import_markdown_path(&unsafe_zip, None, &blobs),
        Err(CoreError::InvalidInput(_))
    ));
}
