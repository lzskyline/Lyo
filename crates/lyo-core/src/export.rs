//! Rust-only Typst PDF export.
//!
//! The document values are serialized as JSON and exposed to a static Typst
//! template through a virtual file system. User text is therefore data read by
//! Typst, never source code concatenated into the template.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use serde::Serialize;

use crate::blobs::publish_rename;
use crate::projection::{extract_document_ast, DocumentNode};
use crate::storage::{map_io, VaultStorage};
use crate::{CoreError, Result as CoreResult};
use typst::foundations::Bytes;
use typst::syntax::{FileId, Source};
use typst::text::{Font, FontBook};
use typst::utils::LazyHash;
use typst::{Library, LibraryExt, World};
use typst_kit::fonts::FontStore;
use typst_layout::PagedDocument;

const TEMPLATE: &str = r#"
#import "tokens.typ": lyo-font-size-body, lyo-line-height-body
#let data = json("data.json")
#set page(paper: "a4", margin: 18pt)
#set text(size: 10pt)
#outline(title: [目录])
= #data.title
#data.subtitle

#for section in data.sections [
  == #section.heading
  #section.body
]

#for table_data in data.tables [
  #let cells = ()
  #for row in table_data.rows [
    #for cell in row.cells [
      #let cells = cells.push(table.cell(
        colspan: cell.colspan,
        rowspan: cell.rowspan,
      )[#cell.text])
    ]
  ]
  #table(columns: 2, ..cells)
]

#image("diagram.svg", width: 72pt)
"#;

const DESIGN_TOKENS: &str =
    include_str!("../../../packages/design-tokens/src/generated/tokens.typ");

/// Input data for the safe JSON-backed template.
#[derive(Debug, Clone, Serialize)]
pub struct PdfDocumentData {
    pub title: String,
    pub subtitle: String,
    pub status: String,
    pub sections: Vec<PdfSection>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PdfSection {
    pub heading: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PdfTableCell {
    pub text: String,
    pub colspan: u32,
    pub rowspan: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct PdfTableRow {
    pub cells: Vec<PdfTableCell>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PdfTable {
    pub rows: Vec<PdfTableRow>,
}

#[derive(Debug, Serialize)]
struct TemplateData<'a> {
    #[serde(flatten)]
    document: &'a PdfDocumentData,
    tables: &'a [PdfTable],
}

/// Export errors are deliberately opaque to avoid leaking document text into
/// logs while preserving enough context for callers to handle failure.
#[derive(Debug, thiserror::Error)]
pub enum PdfExportError {
    #[error("could not serialize PDF input data")]
    Serialize(#[from] serde_json::Error),
    #[error("Typst compilation failed")]
    Compile,
    #[error("Typst PDF conversion failed")]
    Pdf,
}

/// Result and timing evidence for one export invocation.
#[derive(Debug, Clone, PartialEq)]
pub struct PdfExportReport {
    pub pdf: Vec<u8>,
    pub elapsed_ms: f64,
    pub source_bytes: usize,
}

/// Compile a document with a static template and virtual JSON/SVG files.
pub fn export_pdf(data: &PdfDocumentData) -> Result<PdfExportReport, PdfExportError> {
    let tables = vec![PdfTable {
        rows: vec![PdfTableRow {
            cells: vec![PdfTableCell {
                text: "合并单元格表格验证".to_owned(),
                colspan: 2,
                rowspan: 1,
            }],
        }],
    }];
    export_pdf_with_tables(data, &tables)
}

/// Compile a document with explicit row/column spans supplied as JSON data.
pub fn export_pdf_with_tables(
    data: &PdfDocumentData,
    tables: &[PdfTable],
) -> Result<PdfExportReport, PdfExportError> {
    let template_data = TemplateData {
        document: data,
        tables,
    };
    let json = serde_json::to_vec(&template_data)?;
    let source_bytes = json.len();
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40" viewBox="0 0 120 40"><path d="M4 36h112V4H4z" fill="none" stroke="black"/><path d="M12 28l18-16 18 16 18-16 18 16" fill="none" stroke="black"/></svg>"#;
    let world = VirtualWorld::new(TEMPLATE, json, svg).map_err(|_| PdfExportError::Compile)?;
    let start = Instant::now();
    let compiled = typst::compile::<PagedDocument>(&world);
    let document = compiled.output.map_err(|_| PdfExportError::Compile)?;
    let pdf_options = typst_pdf::PdfOptions {
        pretty: true,
        ..typst_pdf::PdfOptions::default()
    };
    let pdf = typst_pdf::pdf(&document, &pdf_options).map_err(|_| PdfExportError::Pdf)?;
    Ok(PdfExportReport {
        pdf,
        elapsed_ms: start.elapsed().as_secs_f64() * 1000.0,
        source_bytes,
    })
}

struct VirtualWorld {
    library: LazyHash<Library>,
    fonts: Arc<FontStore>,
    main: FileId,
    sources: HashMap<FileId, Source>,
    files: HashMap<FileId, Bytes>,
}

impl VirtualWorld {
    fn new(template: &str, json: Vec<u8>, svg: &[u8]) -> Result<Self, ()> {
        Self::with_files(
            template,
            json,
            [("diagram.svg".into(), Bytes::new(svg.to_vec()))],
        )
    }

    fn with_files(
        template: &str,
        json: Vec<u8>,
        assets: impl IntoIterator<Item = (String, Bytes)>,
    ) -> Result<Self, ()> {
        let main = virtual_id("main.typ")?;
        let tokens_id = virtual_id("tokens.typ")?;
        let sources = HashMap::from([
            (main, Source::new(main, template.to_owned())),
            (tokens_id, Source::new(tokens_id, DESIGN_TOKENS.to_owned())),
        ]);
        let mut files = HashMap::from([(virtual_id("data.json")?, Bytes::new(json))]);
        for (name, bytes) in assets {
            files.insert(virtual_id(&name)?, bytes);
        }
        Ok(Self {
            library: LazyHash::new(Library::default()),
            fonts: font_store(),
            main,
            sources,
            files,
        })
    }
}

fn font_store() -> Arc<FontStore> {
    static STORE: OnceLock<Arc<FontStore>> = OnceLock::new();
    STORE
        .get_or_init(|| {
            let mut fonts = FontStore::new();
            fonts.extend(typst_kit::fonts::system());
            fonts.extend(typst_kit::fonts::embedded());
            Arc::new(fonts)
        })
        .clone()
}

impl World for VirtualWorld {
    fn library(&self) -> &LazyHash<Library> {
        &self.library
    }

    fn book(&self) -> &LazyHash<FontBook> {
        self.fonts.book()
    }

    fn main(&self) -> FileId {
        self.main
    }

    fn source(&self, id: FileId) -> typst::diag::FileResult<Source> {
        self.sources.get(&id).cloned().ok_or_else(|| {
            typst::diag::FileError::NotFound(PathBuf::from(id.vpath().get_without_slash()))
        })
    }

    fn file(&self, id: FileId) -> typst::diag::FileResult<Bytes> {
        self.files.get(&id).cloned().ok_or_else(|| {
            typst::diag::FileError::NotFound(PathBuf::from(id.vpath().get_without_slash()))
        })
    }

    fn font(&self, index: usize) -> Option<Font> {
        self.fonts.font(index)
    }

    fn today(
        &self,
        _offset: Option<typst::foundations::Duration>,
    ) -> Option<typst::foundations::Datetime> {
        None
    }
}

fn path(value: &str) -> Result<typst::syntax::VirtualPath, ()> {
    typst::syntax::VirtualPath::new(value).map_err(|_| ())
}

fn virtual_id(value: &str) -> Result<FileId, ()> {
    Ok(FileId::new(typst::syntax::RootedPath::new(
        typst::syntax::VirtualRoot::Project,
        path(value)?,
    )))
}

#[cfg(test)]
mod tests {
    use super::{export_pdf, PdfDocumentData, PdfSection};

    #[test]
    fn json_data_cannot_execute_typst_markup() {
        let data = PdfDocumentData {
            title: "安全导出".to_owned(),
            subtitle: "#panic(\"inject\") = fake *bold*".to_owned(),
            status: "通过".to_owned(),
            sections: vec![PdfSection {
                heading: "中文标题".to_owned(),
                body: "含有 #panic(\"inject\")、= fake、*bold* 的原文".to_owned(),
            }],
        };
        let result = export_pdf(&data);
        assert!(result.is_ok());
        if let Ok(report) = result {
            assert!(report.pdf.starts_with(b"%PDF-"));
            assert!(report.elapsed_ms >= 0.0);
            assert!(report.source_bytes > 100);
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct MarkdownExportReport {
    pub exported_pages: usize,
    pub exported_assets: usize,
    pub output_files: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PdfExportSummary {
    pub output_path: String,
    pub bytes_written: usize,
    pub elapsed_ms: f64,
    pub embedded_diagrams: usize,
    pub embedded_images: usize,
}

impl VaultStorage {
    pub fn export_page_markdown(
        &self,
        doc_id: &str,
        output_dir: &Path,
        blobs_root: &Path,
    ) -> CoreResult<MarkdownExportReport> {
        let page = self
            .list_tree()?
            .into_iter()
            .find(|page| page.doc_id == doc_id)
            .ok_or(CoreError::NotFound)?;
        fs::create_dir_all(output_dir).map_err(map_io)?;
        let mut report = MarkdownExportReport::default();
        self.write_markdown(
            &page,
            output_dir,
            &safe_stem(&page.title),
            blobs_root,
            &mut report,
        )?;
        Ok(report)
    }

    pub fn export_subtree_markdown(
        &self,
        root_doc_id: Option<&str>,
        output_dir: &Path,
        blobs_root: &Path,
    ) -> CoreResult<MarkdownExportReport> {
        let pages = self.list_tree()?;
        let ids: HashSet<_> = pages.iter().map(|page| page.doc_id.as_str()).collect();
        if root_doc_id.is_some_and(|id| !ids.contains(id)) {
            return Err(CoreError::NotFound);
        }
        let mut children: HashMap<Option<&str>, Vec<&crate::PageEntry>> = HashMap::new();
        for page in &pages {
            let parent = page.parent_id.as_deref().filter(|id| ids.contains(id));
            children.entry(parent).or_default().push(page);
        }
        for group in children.values_mut() {
            group.sort_by(|a, b| (&a.title, &a.doc_id).cmp(&(&b.title, &b.doc_id)));
        }
        let roots = match root_doc_id {
            Some(id) => pages.iter().filter(|page| page.doc_id == id).collect(),
            None => children.get(&None).cloned().unwrap_or_default(),
        };
        fs::create_dir_all(output_dir).map_err(map_io)?;
        let mut report = MarkdownExportReport::default();
        let mut pending = vec![(output_dir.to_path_buf(), roots)];
        while let Some((dir, group)) = pending.pop() {
            let mut names = HashSet::from([String::from("assets")]);
            for page in group {
                let stem = safe_stem(&page.title);
                let mut name = stem.clone();
                let mut suffix = 2;
                while !names.insert(name.to_lowercase()) {
                    name = format!("{stem}-{suffix}");
                    suffix += 1;
                }
                self.write_markdown(page, &dir, &name, blobs_root, &mut report)?;
                if let Some(group) = children.get(&Some(page.doc_id.as_str())) {
                    let child_dir = dir.join(name);
                    ensure_export_directory(&child_dir)?;
                    pending.push((child_dir, group.clone()));
                }
            }
        }
        Ok(report)
    }

    fn write_markdown(
        &self,
        page: &crate::PageEntry,
        dir: &Path,
        stem: &str,
        blobs: &Path,
        report: &mut MarkdownExportReport,
    ) -> CoreResult<()> {
        let mut doc = extract_document_ast(&self.load_loro(&page.doc_id)?);
        self.export_assets(&mut doc, &dir.join("assets"), blobs, report)?;
        let path = dir.join(format!("{stem}.md"));
        write_export_file(&path, markdown_blocks(&doc.children).as_bytes())?;
        report.exported_pages += 1;
        report
            .output_files
            .push(path.to_string_lossy().into_owned());
        Ok(())
    }

    fn export_assets(
        &self,
        node: &mut DocumentNode,
        assets: &Path,
        blobs: &Path,
        report: &mut MarkdownExportReport,
    ) -> CoreResult<()> {
        if let Some(hash) = asset_hash(node) {
            let bytes = self.get_blob(blobs, hash)?;
            let source_name = if node.kind == "image" {
                node.attr("src")
            } else {
                node.attr("name")
            };
            let extension = Path::new(source_name)
                .extension()
                .and_then(|s| s.to_str())
                .filter(|s| {
                    !s.is_empty() && s.len() <= 12 && s.bytes().all(|b| b.is_ascii_alphanumeric())
                });
            let format = image::guess_format(&bytes)
                .ok()
                .and_then(|format| format.extensions_str().first().copied());
            let name = match extension
                .or(format)
                .or_else(|| valid_svg(&bytes).then_some("svg"))
            {
                Some(extension) => format!("{hash}.{extension}"),
                None => hash.into(),
            };
            ensure_export_directory(assets)?;
            let path = assets.join(&name);
            match fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_file() && fs::read(&path).map_err(map_io)? == bytes => {}
                Ok(_) => {
                    return Err(CoreError::InvalidInput(
                        "invalid existing export asset".into(),
                    ))
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    write_export_file(&path, &bytes)?;
                    report.exported_assets += 1;
                }
                Err(error) => return Err(map_io(error)),
            }
            node.attrs
                .insert("export_path".into(), format!("assets/{name}").into());
        }
        for child in &mut node.children {
            self.export_assets(child, assets, blobs, report)?;
        }
        Ok(())
    }
}

pub(crate) fn document_asset_hashes(doc: &loro::LoroDoc) -> Vec<String> {
    fn collect(node: &DocumentNode, result: &mut std::collections::BTreeSet<String>) {
        if let Some(hash) = asset_hash(node) {
            result.insert(hash.into());
        }
        for child in &node.children {
            collect(child, result);
        }
    }

    let mut hashes = std::collections::BTreeSet::new();
    collect(&extract_document_ast(doc), &mut hashes);
    hashes.into_iter().collect()
}

fn asset_hash(node: &DocumentNode) -> Option<&str> {
    let value = match node.kind.as_str() {
        "image" => node.attr("src"),
        "file_attachment" => node.attr("id"),
        _ => return None,
    };
    let value = value
        .strip_prefix("cas://")
        .or_else(|| value.strip_prefix("cas:"))
        .or_else(|| value.strip_prefix("blob:"))
        .unwrap_or(value);
    let hash = value.split('/').next()?;
    (hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
    .then_some(hash)
}

fn safe_stem(title: &str) -> String {
    let mut name = String::new();
    for ch in title.trim().chars() {
        if name.len() + ch.len_utf8() > 180 {
            break;
        }
        name.push(
            if ch.is_control() || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
            {
                '_'
            } else {
                ch
            },
        );
    }
    let name = name.trim_matches(['.', ' ']);
    match name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase()
        .as_str()
    {
        "" => "Untitled".into(),
        "CON" | "NUL" | "PRN" | "AUX" | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6"
        | "COM7" | "COM8" | "COM9" | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6"
        | "LPT7" | "LPT8" | "LPT9" => format!("_{name}"),
        _ => name.into(),
    }
}

fn ensure_export_directory(dir: &Path) -> CoreResult<()> {
    match fs::create_dir(dir) {
        Ok(()) => Ok(()),
        Err(error)
            if error.kind() == std::io::ErrorKind::AlreadyExists
                && fs::symlink_metadata(dir).map_err(map_io)?.is_dir() =>
        {
            Ok(())
        }
        Err(error) => Err(map_io(error)),
    }
}

// Publish complete files without following an existing destination symlink.
fn write_export_file(path: &Path, bytes: &[u8]) -> CoreResult<()> {
    let temporary = path.with_file_name(format!(".lyo-{}.tmp", ulid::Ulid::new()));
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temporary)
        .map_err(map_io)?;
    let result = file
        .write_all(bytes)
        .map_err(map_io)
        .and_then(|()| file.sync_all().map_err(map_io));
    drop(file);
    let result = result.and_then(|()| publish_rename(&temporary, path));
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

fn valid_svg(bytes: &[u8]) -> bool {
    std::str::from_utf8(bytes)
        .ok()
        .and_then(|source| roxmltree::Document::parse(source).ok())
        .is_some_and(|doc| doc.root_element().has_tag_name("svg"))
}

pub(crate) fn markdown_options() -> pulldown_cmark::Options {
    use pulldown_cmark::Options;
    Options::ENABLE_TABLES
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_GFM
        | Options::ENABLE_MATH
        | Options::ENABLE_WIKILINKS
}

fn markdown_text(value: &str) -> String {
    let mut escaped = String::new();
    for ch in value.chars() {
        if matches!(
            ch,
            '\\' | '*'
                | '_'
                | '`'
                | '['
                | ']'
                | '<'
                | '>'
                | '&'
                | '$'
                | '~'
                | '#'
                | '!'
                | '+'
                | '-'
                | '.'
                | ')'
                | '='
        ) {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

fn html_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn markdown_destination(value: &str) -> String {
    use percent_encoding::{utf8_percent_encode, AsciiSet, CONTROLS};
    const DESTINATION: &AsciiSet = &CONTROLS
        .add(b' ')
        .add(b'(')
        .add(b')')
        .add(b'<')
        .add(b'>')
        .add(b'\\')
        .add(b'"');
    utf8_percent_encode(value, DESTINATION).to_string()
}

fn mark_attr<'a>(mark: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    mark.get(key).and_then(serde_json::Value::as_str)
}

fn longest_run(value: &str, character: char) -> usize {
    let mut longest = 0;
    let mut run = 0;
    for ch in value.chars() {
        if ch == character {
            run += 1;
            longest = longest.max(run);
        } else {
            run = 0;
        }
    }
    longest
}

fn inline(node: &DocumentNode) -> String {
    match node.kind.as_str() {
        "hard_break" => return "  \n".into(),
        "text" => {}
        _ => return node.children.iter().map(inline).collect(),
    }
    let mut value = markdown_text(&node.text);
    for name in [
        "code",
        "math_inline",
        "bold",
        "italic",
        "strike",
        "underline",
        "text_color",
        "bg_color",
        "link",
        "page_mention",
    ] {
        let Some(mark) = node
            .marks
            .get(name)
            .filter(|mark| mark.as_bool() != Some(false))
        else {
            continue;
        };
        value = match name {
            "code" => {
                let ticks = "`".repeat(longest_run(&node.text, '`') + 1);
                let padded = node.text.starts_with(['`', ' ']) || node.text.ends_with(['`', ' ']);
                let pad = if padded && !node.text.chars().all(|ch| ch == ' ') {
                    " "
                } else {
                    ""
                };
                format!("{ticks}{pad}{}{pad}{ticks}", node.text)
            }
            "math_inline" => {
                let source = if node.text.is_empty() {
                    mark_attr(mark, "source").unwrap_or_default()
                } else {
                    &node.text
                };
                format!("${source}$")
            }
            "bold" => wrap_mark(&value, "**"),
            "italic" => wrap_mark(&value, "*"),
            "strike" => wrap_mark(&value, "~~"),
            "underline" => format!("<u>{value}</u>"),
            "text_color" | "bg_color" => {
                let color = html_escape(mark_attr(mark, "color").unwrap_or("default"));
                let attribute = if name == "text_color" {
                    "data-text-color"
                } else {
                    "data-bg-color"
                };
                format!("<span {attribute}=\"{color}\">{value}</span>")
            }
            "link" => {
                let href = markdown_destination(mark_attr(mark, "href").unwrap_or_default());
                let title = mark_attr(mark, "title").map_or_else(String::new, |title| {
                    format!(
                        " \"{}\"",
                        title
                            .replace('\\', "\\\\")
                            .replace('"', "\\\"")
                            .replace(['\r', '\n'], " ")
                    )
                });
                format!("[{value}]({href}{title})")
            }
            "page_mention" => {
                let label = mark_attr(mark, "label").unwrap_or(&node.text);
                match mark_attr(mark, "anchor").filter(|anchor| !anchor.is_empty()) {
                    Some(anchor) => format!("[[{label}#{anchor}]]"),
                    None => format!("[[{label}]]"),
                }
            }
            _ => value,
        };
    }
    value
}

fn wrap_mark(value: &str, marker: &str) -> String {
    let body = value.trim();
    if body.is_empty() {
        return value.into();
    }
    let start = value.len() - value.trim_start().len();
    let prefix = value.get(..start).unwrap_or_default();
    let suffix = value.get(start + body.len()..).unwrap_or_default();
    format!("{prefix}{marker}{body}{marker}{suffix}")
}

fn alert_label(tone: &str) -> &'static str {
    match tone {
        "green" | "tip" => "TIP",
        "purple" | "important" => "IMPORTANT",
        "yellow" | "orange" | "warning" => "WARNING",
        "red" | "caution" => "CAUTION",
        _ => "NOTE",
    }
}

fn markdown_blocks(nodes: &[DocumentNode]) -> String {
    nodes
        .iter()
        .map(markdown_block)
        .filter(|s| !s.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn markdown_list(node: &DocumentNode) -> String {
    node.children
        .iter()
        .enumerate()
        .map(|(index, item)| {
            let marker = match node.kind.as_str() {
                "ordered_list" => {
                    format!("{}. ", node.number("order", 1).saturating_add(index as u64))
                }
                _ => "- ".into(),
            };
            let checked = if node.kind != "task_list" {
                ""
            } else if item.flag("checked") {
                "[x] "
            } else {
                "[ ] "
            };
            let body = markdown_blocks(&item.children);
            let indent = " ".repeat(marker.len());
            let body = body.replace('\n', &format!("\n{indent}"));
            format!("{marker}{checked}{body}")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn blockquote(body: &str) -> String {
    body.split('\n')
        .map(|line| format!("> {line}"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn fenced(language: &str, body: &str) -> String {
    let language = language
        .split_whitespace()
        .next()
        .filter(|language| !language.contains('`'))
        .unwrap_or_default();
    let fence = "`".repeat((longest_run(body, '`') + 1).max(3));
    format!(
        "{fence}{language}\n{body}{newline}{fence}",
        newline = if body.ends_with('\n') { "" } else { "\n" }
    )
}

fn asset_destination(node: &DocumentNode) -> &str {
    node.attrs
        .get("export_path")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_else(|| node.attr(if node.kind == "image" { "src" } else { "id" }))
}

fn comment_attr(value: &str) -> String {
    html_escape(value)
        .replace('-', "&#45;")
        .replace('\n', "&#10;")
        .replace('\r', "&#13;")
}

fn markdown_block(node: &DocumentNode) -> String {
    match node.kind.as_str() {
        "paragraph" | "text" | "hard_break" => inline(node),
        "heading" => format!(
            "{} {}",
            "#".repeat(node.number("level", 1).clamp(1, 4) as usize),
            inline(node)
        ),
        "bullet_list" | "ordered_list" | "task_list" => markdown_list(node),
        "blockquote" => blockquote(&markdown_blocks(&node.children)),
        "callout" => blockquote(&format!(
            "[!{}]\n{}",
            alert_label(node.attr("tone")),
            markdown_blocks(&node.children)
        )),
        "toggle" => format!(
            "<details{}><summary>{}</summary>\n\n{}\n\n</details>",
            if node.flag("open") {
                " open=\"open\""
            } else {
                ""
            },
            html_escape(node.attr("summary")),
            markdown_blocks(&node.children)
        ),
        "horizontal_rule" => "---".into(),
        "code_block" => fenced(node.attr("language"), &node.text_content()),
        "diagram" => fenced(node.attr("engine"), node.attr("source")),
        "math_block" => format!("$$\n{}\n$$", node.attr("source")),
        "image" => {
            let image = format!(
                "![{}]({})",
                markdown_text(node.attr("alt")),
                markdown_destination(asset_destination(node))
            );
            let caption = node.attr("caption").trim();
            if caption.is_empty() {
                image
            } else {
                format!("{image}\n\n{}", markdown_text(caption))
            }
        }
        "file_attachment" => format!(
            "[{}]({})",
            markdown_text(node.attr("name")),
            markdown_destination(asset_destination(node))
        ),
        "unknown_block" => format!(
            "<!-- lyo:unknown_block original_type=\"{}\" raw=\"{}\" -->",
            comment_attr(node.attr("original_type")),
            comment_attr(node.attr("raw"))
        ),
        "table" => markdown_table(node),
        _ => markdown_blocks(&node.children),
    }
}

fn markdown_table(node: &DocumentNode) -> String {
    let rows = &node.children;
    let Some(first) = rows.first() else {
        return String::new();
    };
    let columns = first.children.len();
    let simple = columns > 0 && rows.iter().enumerate().all(|(index, row)| {
        row.children.len() == columns && row.children.iter().all(|cell| {
            (index == 0 || cell.kind != "table_header")
                && cell.number("rowspan", 1) == 1
                && cell.number("colspan", 1) == 1
                && matches!(cell.attr("background"), "" | "default")
                && matches!(cell.children.as_slice(), [block] if block.kind == "paragraph" && !block.text_content().contains(['\n', '\r']))
        })
    });
    if !simple {
        return html_table(node);
    }
    let mut result = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        let cells = row
            .children
            .iter()
            .map(|cell| inline(cell).replace('|', "\\|"))
            .collect::<Vec<_>>();
        result.push(format!("| {} |", cells.join(" | ")));
        if index == 0 {
            result.push(format!("|{}", " --- |".repeat(columns)));
        }
    }
    result.join("\n")
}

fn html_table(node: &DocumentNode) -> String {
    let mut html = String::from("<table>\n");
    for row in &node.children {
        html.push_str("<tr>");
        for cell in &row.children {
            let tag = if cell.kind == "table_header" {
                "th"
            } else {
                "td"
            };
            let colspan = cell.number("colspan", 1);
            let rowspan = cell.number("rowspan", 1);
            let background = cell.attr("background");
            let color = if background.is_empty() || background == "default" {
                String::new()
            } else {
                format!(" data-background=\"{}\"", html_escape(background))
            };
            let body = markdown_blocks(&cell.children);
            let mut contents = String::new();
            pulldown_cmark::html::push_html(
                &mut contents,
                pulldown_cmark::Parser::new_ext(&body, markdown_options()),
            );
            let contents = contents.trim_end().replace('\n', "&#10;");
            html.push_str(&format!(
                "<{tag} colspan=\"{colspan}\" rowspan=\"{rowspan}\"{color}>{contents}</{tag}>"
            ));
        }
        html.push_str("</tr>\n");
    }
    html.push_str("</table>");
    html
}

const PAGE_TEMPLATE: &str = r#"
#import "tokens.typ": *
#let data = json("data.json")
#let dark = data.theme == "dark"
#let palette = if dark {
  (
    default: (lyo-dark-semantic-default-text, lyo-dark-semantic-default-bg),
    gray: (lyo-dark-semantic-gray-text, lyo-dark-semantic-gray-bg),
    red: (lyo-dark-semantic-red-text, lyo-dark-semantic-red-bg),
    orange: (lyo-dark-semantic-orange-text, lyo-dark-semantic-orange-bg),
    yellow: (lyo-dark-semantic-yellow-text, lyo-dark-semantic-yellow-bg),
    green: (lyo-dark-semantic-green-text, lyo-dark-semantic-green-bg),
    blue: (lyo-dark-semantic-blue-text, lyo-dark-semantic-blue-bg),
    purple: (lyo-dark-semantic-purple-text, lyo-dark-semantic-purple-bg),
  )
} else {
  (
    default: (lyo-semantic-default-text, lyo-semantic-default-bg),
    gray: (lyo-semantic-gray-text, lyo-semantic-gray-bg),
    red: (lyo-semantic-red-text, lyo-semantic-red-bg),
    orange: (lyo-semantic-orange-text, lyo-semantic-orange-bg),
    yellow: (lyo-semantic-yellow-text, lyo-semantic-yellow-bg),
    green: (lyo-semantic-green-text, lyo-semantic-green-bg),
    blue: (lyo-semantic-blue-text, lyo-semantic-blue-bg),
    purple: (lyo-semantic-purple-text, lyo-semantic-purple-bg),
  )
}
#let color(name, index) = rgb(palette.at(name, default: palette.default).at(index))
#let px(size) = float(size.trim("px")) * 0.75pt
#let cjk-fonts = (lyo-font-macos, lyo-font-windows, lyo-font-android).map(stack => stack.split(", ").first())
#set document(title: data.title)
#set page(
  paper: "a4",
  fill: color("default", 1),
  header: align(right, text(fill: color("gray", 0), data.title)),
  footer: context align(center, [第 #counter(page).display() / #counter(page).final().first() 页]),
)
#set text(font: cjk-fonts, lang: "zh", region: "cn", size: px(lyo-font-size-body), fill: color("default", 0))
#set par(leading: (float(lyo-line-height-body) - 1) * 1em, spacing: px(lyo-paragraph-gap))
#show heading: it => {
  let sizes = (lyo-heading-1, lyo-heading-2, lyo-heading-3, lyo-heading-4)
  set text(size: px(sizes.at(calc.min(it.level, sizes.len()) - 1)))
  it
}
#let attrs(node, key, fallback: "") = {
  let value = node.attrs.at(key, default: fallback)
  if value == none { fallback } else { value }
}
#let mark-attr(node, mark, key, fallback: "") = {
  let value = node.marks.at(mark, default: (:))
  if type(value) == dictionary { value.at(key, default: fallback) } else { fallback }
}
#let span(node) = {
  let m = node.marks
  let result = text(node.text)
  if "code" in m { result = raw(node.text) }
  if "math_inline" in m {
    let source = if node.text == "" {
      mark-attr(node, "math_inline", "source", fallback: "")
    } else {
      node.text
    }
    result = emph(source)
  }
  if "bold" in m { result = strong(result) }
  if "italic" in m { result = emph(result) }
  if "strike" in m { result = strike(result) }
  if "underline" in m { result = underline(result) }
  if "text_color" in m { result = text(fill: color(mark-attr(node, "text_color", "color"), 0), result) }
  if "bg_color" in m { result = highlight(fill: color(mark-attr(node, "bg_color", "color"), 1), result) }
  if "link" in m {
    let href = mark-attr(node, "link", "href")
    if type(href) == str and href.starts-with(regex("^(https?://|mailto:)")) {
      result = link(href, underline(result))
    }
  }
  result
}
#let render(node) = {
  let body = () => node.children.map(render).join()
  let items = () => node.children.map(item => item.children.map(render).join())
  let kind = node.kind
  if kind == "text" { span(node) }
  else if kind == "hard_break" { linebreak() }
  else if kind == "paragraph" { par(body()) }
  else if kind == "heading" { heading(level: attrs(node, "level", fallback: 1), body()) }
  else if kind == "bullet_list" { list(..items()) }
  else if kind == "ordered_list" { enum(start: attrs(node, "order", fallback: 1), ..items()) }
  else if kind == "task_list" {
    list(marker: [], ..node.children.map(item => [
      #box(if attrs(item, "checked", fallback: false) { [☑] } else { [☐] })
      #item.children.map(render).join()
    ]))
  }
  else if kind == "blockquote" { quote(block: true, body()) }
  else if kind == "callout" {
    block(fill: color(attrs(node, "tone"), 1), inset: 2 * px(lyo-grid), width: 100%, body())
  }
  else if kind == "toggle" { block([#strong(attrs(node, "summary")) #body()]) }
  else if kind == "horizontal_rule" { line(length: 100%, stroke: color("gray", 0)) }
  else if kind == "code_block" {
    raw(node.children.map(child => child.text).join(), block: true)
  }
  else if kind == "math_block" { align(center, emph(attrs(node, "source"))) }
  else if kind == "diagram" or kind == "image" {
    let file = attrs(node, "pdf_asset")
    if file != "" {
      if kind == "image" and attrs(node, "caption").trim() != "" {
        grid(columns: 1fr, image(file, width: 90%), text(fill: color("gray", 0), attrs(node, "caption")))
      } else {
        block(align(center, image(file, width: 90%)))
      }
    }
    else if kind == "diagram" { raw(attrs(node, "source"), block: true) }
    else { par(attrs(node, "alt")) }
  }
  else if kind == "file_attachment" { par(attrs(node, "name")) }
  else if kind == "unknown_block" { raw(attrs(node, "raw"), block: true) }
  else if kind == "table" {
    let as-cell = cell => table.cell(
      x: attrs(cell, "pdf_x", fallback: 0), y: attrs(cell, "pdf_y", fallback: 0),
      colspan: attrs(cell, "pdf_colspan", fallback: 1),
      rowspan: attrs(cell, "pdf_rowspan", fallback: 1),
      fill: if cell.kind == "table_header" { color("gray", 1) } else {
        color(attrs(cell, "background"), 1)
      },
      cell.children.map(render).join(),
    )
    let cells = node.children.map(row => row.children).flatten()
    let header-rows = attrs(node, "pdf_header_rows", fallback: 0)
    let headers = cells.filter(cell => attrs(cell, "pdf_y", fallback: 0) < header-rows)
    let rest = cells.filter(cell => attrs(cell, "pdf_y", fallback: 0) >= header-rows)
    let first = if headers.len() == 0 { () } else { (table.header(repeat: true, ..headers.map(as-cell)),) }
    table(columns: attrs(node, "pdf_columns", fallback: 1), ..first, ..rest.map(as-cell))
  }
  else { body() }
}
#if data.title.trim() != "" {
  align(center, text(size: px(lyo-heading-1), weight: "bold", data.title))
}
#if data.has_headings { outline(title: [目录]) }
#render(data.ast)
"#;

#[derive(Serialize)]
struct PageTemplateData<'a> {
    title: &'a str,
    theme: &'a str,
    ast: &'a DocumentNode,
    has_headings: bool,
}

#[derive(Default)]
struct PdfAssets {
    files: HashMap<String, Bytes>,
    diagrams: usize,
    images: usize,
}

impl PdfAssets {
    fn prepare(
        &mut self,
        vault: &VaultStorage,
        blobs_root: &Path,
        theme: &str,
        node: &mut DocumentNode,
    ) -> CoreResult<bool> {
        // Only paths registered below may be provided to Typst's image loader.
        node.attrs.remove("pdf_asset");
        let mut has_headings = node.kind == "heading";
        for child in &mut node.children {
            has_headings |= self.prepare(vault, blobs_root, theme, child)?;
        }
        match node.kind.as_str() {
            "table" => position_pdf_cells(node),
            "heading" => {
                let level = node.number("level", 1).clamp(1, 4);
                node.attrs.insert("level".into(), level.into());
            }
            "ordered_list" => {
                let start = node.number("order", 1).min(i64::MAX as u64);
                node.attrs.insert("order".into(), start.into());
            }
            "diagram" => {
                if let Some((key, svg)) = cached_diagram(vault, theme, node)? {
                    self.embed(node, format!("diagrams/{key}.svg"), svg);
                    self.diagrams += 1;
                }
            }
            "image" => {
                if let Some(hash) = asset_hash(node) {
                    if let Ok(bytes) = vault.get_blob(blobs_root, hash) {
                        if let Some((extension, bytes)) = validate_pdf_image(bytes) {
                            self.embed(node, format!("images/{hash}.{extension}"), bytes);
                            self.images += 1;
                        }
                    }
                }
            }
            _ => {}
        }
        Ok(has_headings)
    }

    fn embed(&mut self, node: &mut DocumentNode, name: String, bytes: Bytes) {
        node.attrs.insert("pdf_asset".into(), name.clone().into());
        self.files.entry(name).or_insert(bytes);
    }
}

fn cached_diagram(
    vault: &VaultStorage,
    theme: &str,
    node: &DocumentNode,
) -> CoreResult<Option<(String, Bytes)>> {
    let engine = node.attr("engine");
    // Mirrors CACHE_VERSION and the SHA-256 tuple used by packages/diagrams.
    let version = match engine {
        "mermaid" => "12.4.0",
        "plantuml" => "1.2026.10",
        _ => return Ok(None),
    };
    let theme = if theme == "dark" { theme } else { "default" };
    let themes = if theme == "default" {
        [Some(theme), None]
    } else {
        [Some(theme), Some("default")]
    };
    for theme in themes.into_iter().flatten() {
        let key = crate::storage::sha256_hex(
            format!("{engine}|{version}|{theme}|system|{}", node.attr("source")).as_bytes(),
        );
        if let Some(svg) = vault.get_diagram_svg(&key)? {
            let bytes = Bytes::new(svg.into_bytes());
            if typst::visualize::SvgImage::new(bytes.clone()).is_ok() {
                return Ok(Some((key, bytes)));
            }
        }
    }
    Ok(None)
}

fn validate_pdf_image(bytes: Vec<u8>) -> Option<(&'static str, Bytes)> {
    use typst::visualize::{ExchangeFormat, RasterImage, SvgImage};
    let format = image::guess_format(&bytes).ok();
    let bytes = Bytes::new(bytes);
    let (extension, format) = match format {
        Some(image::ImageFormat::Png) => ("png", ExchangeFormat::Png),
        Some(image::ImageFormat::Jpeg) => ("jpg", ExchangeFormat::Jpg),
        Some(image::ImageFormat::Gif) => ("gif", ExchangeFormat::Gif),
        Some(image::ImageFormat::WebP) => ("webp", ExchangeFormat::Webp),
        _ => {
            return (valid_svg(&bytes) && SvgImage::new(bytes.clone()).is_ok())
                .then_some(("svg", bytes));
        }
    };
    RasterImage::plain(bytes.clone(), format).ok()?;
    Some((extension, bytes))
}

fn position_pdf_cells(table: &mut DocumentNode) {
    let mut occupied_until = Vec::new();
    let mut header_rows = table
        .children
        .iter()
        .take_while(|row| {
            !row.children.is_empty() && row.children.iter().all(|cell| cell.kind == "table_header")
        })
        .count();
    let row_count = table.children.len();
    for (y, row) in table.children.iter_mut().enumerate() {
        let mut x = 0;
        for cell in &mut row.children {
            let colspan = cell.number("colspan", 1).clamp(1, 256) as usize;
            let rowspan = (cell.number("rowspan", 1).clamp(1, 256) as usize).min(row_count - y);
            while let Some((dx, _)) = occupied_until
                .iter()
                .skip(x)
                .take(colspan)
                .enumerate()
                .find(|(_, until)| **until > y)
            {
                x += dx + 1;
            }
            if x + colspan > occupied_until.len() {
                occupied_until.resize(x + colspan, 0);
            }
            if let Some(span) = occupied_until.get_mut(x..x + colspan) {
                span.fill(y + rowspan);
            }
            if y < header_rows && y + rowspan > header_rows {
                header_rows = 0;
            }
            for (name, value) in [
                ("pdf_x", x),
                ("pdf_y", y),
                ("pdf_colspan", colspan),
                ("pdf_rowspan", rowspan),
            ] {
                cell.attrs.insert(name.into(), value.into());
            }
            x += colspan;
        }
    }
    table
        .attrs
        .insert("pdf_columns".into(), occupied_until.len().max(1).into());
    table
        .attrs
        .insert("pdf_header_rows".into(), header_rows.into());
}

impl VaultStorage {
    pub fn export_page_pdf_bytes(
        &self,
        doc_id: &str,
        blobs_root: &Path,
        theme: &str,
    ) -> CoreResult<(Vec<u8>, PdfExportSummary)> {
        let started = Instant::now();
        let page = self
            .list_tree()?
            .into_iter()
            .find(|page| page.doc_id == doc_id)
            .ok_or(CoreError::NotFound)?;
        let mut ast = extract_document_ast(&self.load_loro(doc_id)?);
        let mut assets = PdfAssets::default();
        let has_headings = assets.prepare(self, blobs_root, theme, &mut ast)?;
        let data = PageTemplateData {
            title: &page.title,
            theme,
            ast: &ast,
            has_headings,
        };
        let json = serde_json::to_vec(&data).map_err(|_| pdf_error())?;
        let world =
            VirtualWorld::with_files(PAGE_TEMPLATE, json, assets.files).map_err(|_| pdf_error())?;
        let document = typst::compile::<PagedDocument>(&world)
            .output
            .map_err(|_| pdf_error())?;
        let options = typst_pdf::PdfOptions {
            pretty: true,
            ..typst_pdf::PdfOptions::default()
        };
        let bytes = typst_pdf::pdf(&document, &options).map_err(|_| pdf_error())?;
        let summary = PdfExportSummary {
            output_path: String::new(),
            bytes_written: bytes.len(),
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
            embedded_diagrams: assets.diagrams,
            embedded_images: assets.images,
        };
        Ok((bytes, summary))
    }
    pub fn export_page_pdf(
        &self,
        doc_id: &str,
        output_path: &Path,
        blobs_root: &Path,
        theme: &str,
    ) -> CoreResult<PdfExportSummary> {
        let (bytes, mut summary) = self.export_page_pdf_bytes(doc_id, blobs_root, theme)?;
        write_export_file(output_path, &bytes)?;
        summary.output_path = output_path.to_string_lossy().into_owned();
        Ok(summary)
    }
}
fn pdf_error() -> CoreError {
    CoreError::Storage(String::from("PDF export failed"))
}
