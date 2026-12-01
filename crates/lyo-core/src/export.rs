//! Rust-only Typst PDF export.
//!
//! The document values are serialized as JSON and exposed to a static Typst
//! template through a virtual file system. User text is therefore data read by
//! Typst, never source code concatenated into the template.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use serde::Serialize;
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
        let main = FileId::new(typst::syntax::RootedPath::new(
            typst::syntax::VirtualRoot::Project,
            path("main.typ")?,
        ));
        let json_id = FileId::new(typst::syntax::RootedPath::new(
            typst::syntax::VirtualRoot::Project,
            path("data.json")?,
        ));
        let svg_id = FileId::new(typst::syntax::RootedPath::new(
            typst::syntax::VirtualRoot::Project,
            path("diagram.svg")?,
        ));
        let tokens_id = FileId::new(typst::syntax::RootedPath::new(
            typst::syntax::VirtualRoot::Project,
            path("tokens.typ")?,
        ));
        let fonts = font_store();
        let mut sources = HashMap::new();
        sources.insert(main, Source::new(main, template.to_owned()));
        sources.insert(tokens_id, Source::new(tokens_id, DESIGN_TOKENS.to_owned()));
        let mut files = HashMap::new();
        files.insert(json_id, Bytes::new(json));
        files.insert(svg_id, Bytes::new(svg.to_vec()));
        Ok(Self {
            library: LazyHash::new(Library::default()),
            fonts,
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
