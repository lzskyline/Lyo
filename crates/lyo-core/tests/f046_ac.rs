#![allow(clippy::expect_used)]

use loro::ExportMode;
use lyo_core::projection::{build_document_ast, DocumentNode};
use lyo_core::VaultStorage;
use serde_json::json;
use std::collections::BTreeMap;
use std::fs;

fn image_document(caption: &str) -> DocumentNode {
    DocumentNode {
        kind: "doc".into(),
        attrs: serde_json::Map::new(),
        children: vec![DocumentNode {
            kind: "image".into(),
            attrs: serde_json::Map::from_iter([
                ("src".into(), json!("images/example.png")),
                ("alt".into(), json!("示意图")),
                ("caption".into(), json!(caption)),
            ]),
            children: Vec::new(),
            text: String::new(),
            marks: BTreeMap::new(),
        }],
        text: String::new(),
        marks: BTreeMap::new(),
    }
}

#[test]
fn ac_046_02_caption_is_searchable_and_markdown_exported() {
    let vault = VaultStorage::open_in_memory().expect("vault");
    let page = vault.create_page(None, "图片").expect("page");
    let update = build_document_ast(&image_document("架构图说明"))
        .expect("document")
        .export(ExportMode::all_updates())
        .expect("update");
    vault
        .apply_document_update(&page, "f046-caption", &update, "local")
        .expect("apply");
    assert!(vault
        .document_plain_text(&page)
        .expect("plain text")
        .contains("架构图说明"));

    let root = std::env::temp_dir().join(format!("lyo-f046-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).expect("root");
    vault
        .export_page_markdown(&page, &root, &root.join("blobs"))
        .expect("markdown");
    let markdown = fs::read_to_string(root.join("图片.md")).expect("markdown file");
    assert!(markdown.contains("架构图说明"));
    assert!(markdown.contains("images/example.png"));
}

#[test]
fn ac_046_02_caption_is_present_in_typst_export() {
    let vault = VaultStorage::open_in_memory().expect("vault");
    let root = std::env::temp_dir().join(format!("lyo-f046-pdf-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).expect("root");
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>"#;
    let meta = vault
        .put_blob(
            &root.join("blobs"),
            svg,
            "image/svg+xml",
            Some(10),
            Some(10),
        )
        .expect("blob");
    // 两个独立页面各应用一次更新，且标题完全相同：同一页多次应用会走 Loro 合并，
    // 属性冲突按 LWW 决胜，无法可靠覆盖旧图注；标题不同又会让 PDF 元数据本身变化。
    let export_page = |caption: &str, batch: &str| -> Vec<u8> {
        let page = vault.create_page(None, "图片 PDF").expect("page");
        let mut document = image_document(caption);
        document
            .children
            .first_mut()
            .expect("image")
            .attrs
            .insert("src".into(), format!("cas:{}", meta.sha256).into());
        let update = build_document_ast(&document)
            .expect("document")
            .export(ExportMode::all_updates())
            .expect("update");
        vault
            .apply_document_update(&page, batch, &update, "local")
            .expect("apply");
        let (pdf, _) = vault
            .export_page_pdf_bytes(&page, &root.join("blobs"), "default")
            .expect("pdf");
        pdf
    };
    let with_caption = export_page("PDF 图注", "f046-caption-pdf");
    let without_caption = export_page("", "f046-caption-pdf-empty");
    assert!(with_caption.starts_with(b"%PDF-"));
    assert!(without_caption.starts_with(b"%PDF-"));
    // PDF 里的创建时间长度固定，所以带图注的输出必须严格更长。
    assert!(
        with_caption.len() > without_caption.len(),
        "caption must add content to the Typst output ({} vs {} bytes)",
        with_caption.len(),
        without_caption.len()
    );
}
