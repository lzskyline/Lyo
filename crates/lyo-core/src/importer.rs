use crate::blobs::BlobStore;
use crate::projection::DocumentNode;
use crate::storage::{map_io, VaultStorage};
use crate::{CoreError, Result};
use pulldown_cmark::{BlockQuoteKind, CodeBlockKind, Event, LinkType, Tag};
use rusqlite::{params, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use ulid::Ulid;

const MAX_FILES: usize = 10_000;
const MAX_DEPTH: usize = 64;
const MAX_FILE: u64 = 64 * 1024 * 1024;
const MAX_TOTAL: usize = 256 * 1024 * 1024;

#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
pub struct ImportReport {
    pub imported_pages: usize,
    pub created_doc_ids: Vec<String>,
    pub imported_blobs: usize,
    pub skipped_files: Vec<String>,
    pub warnings: Vec<String>,
}

pub(crate) struct ImportPage {
    pub id: String,
    pub parent: Option<String>,
    pub title: String,
    pub existing: bool,
    pub document: Option<DocumentNode>,
}

type Files = BTreeMap<PathBuf, Vec<u8>>;

fn invalid(message: &str) -> CoreError {
    CoreError::InvalidInput(message.into())
}

fn sql(error: rusqlite::Error) -> CoreError {
    CoreError::Storage(error.to_string())
}

pub fn health() -> bool {
    true
}

impl VaultStorage {
    pub fn import_markdown_path(
        &self,
        source_path: &Path,
        parent_id: Option<&str>,
        blobs_root: &Path,
    ) -> Result<ImportReport> {
        let (mut files, selected) = read_input(source_path, false)?;
        let source_root = selected
            .as_ref()
            .map(|_| {
                source_path
                    .parent()
                    .filter(|parent| !parent.as_os_str().is_empty())
                    .unwrap_or_else(|| Path::new("."))
                    .canonicalize()
                    .map_err(map_io)
            })
            .transpose()?;
        let mut report = ImportReport::default();
        let mut markdown: Vec<_> = files
            .keys()
            .filter(|path| {
                selected.as_ref().is_none_or(|file| file == *path) && markdown_path(path)
            })
            .cloned()
            .collect();
        markdown.sort_by_key(|path| path.components().count());
        if markdown.is_empty() {
            report.warnings.push("未找到 Markdown 文件".into());
            return Ok(report);
        }

        let tx = rusqlite::Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)
            .map_err(sql)?;
        let existing = self.list_tree()?;
        if parent_id.is_some_and(|id| !existing.iter().any(|page| page.doc_id == id)) {
            return Err(CoreError::NotFound);
        }
        let mut names = HashMap::new();
        for page in &existing {
            names
                .entry((page.parent_id.clone(), page.title.clone()))
                .or_insert_with(|| page.doc_id.clone());
        }
        let mut plan = ImportPlan {
            names,
            folders: HashMap::new(),
            targets: HashMap::new(),
            pages: Vec::new(),
            parent: parent_id.map(String::from),
        };
        for path in &markdown {
            let id = plan.page(path, true)?;
            plan.targets.insert(path.clone(), id);
        }
        let mut blobs = ImportedBlobs::new();
        for path in &markdown {
            let bytes = files.remove(path).ok_or(CoreError::NotFound)?;
            let source =
                std::str::from_utf8(&bytes).map_err(|_| invalid("Markdown is not UTF-8"))?;
            let children = MarkdownReader {
                path,
                source_root: source_root.as_deref(),
                files: &mut files,
                targets: &plan.targets,
                wolai_targets: None,
                blobs: &mut blobs,
                warnings: &mut report.warnings,
            }
            .parse(source)?;
            let document = DocumentNode::new("doc", children);
            let id = plan.targets.get(path).ok_or(CoreError::NotFound)?;
            let index = plan
                .pages
                .iter()
                .position(|page| &page.id == id)
                .ok_or(CoreError::NotFound)?;
            let page = plan.pages.get_mut(index).ok_or(CoreError::NotFound)?;
            page.document = Some(document);
            report.created_doc_ids.push(id.clone());
        }
        self.persist_import(&tx, parent_id, &plan.pages, false)?;
        persist_import_blobs(&tx, blobs_root, &files, &blobs)?;
        tx.commit().map_err(sql)?;
        report.imported_pages = markdown.len();
        report.imported_blobs = blobs.len();
        let referenced: std::collections::HashSet<_> =
            blobs.values().map(|(path, _)| path).collect();
        report.skipped_files = if selected.is_none() {
            files
                .keys()
                .filter(|path| !referenced.contains(path))
                .map(|path| path.to_string_lossy().into_owned())
                .collect()
        } else {
            Vec::new()
        };
        Ok(report)
    }
}

fn persist_import_blobs(
    tx: &rusqlite::Transaction<'_>,
    blobs_root: &Path,
    files: &Files,
    blobs: &ImportedBlobs,
) -> Result<()> {
    let blob_store = BlobStore::new(blobs_root.to_path_buf());
    for (hash, (path, mime)) in blobs {
        let bytes = files.get(path).ok_or(CoreError::NotFound)?;
        blob_store.write(bytes, hash)?;
        tx.execute(
            "INSERT INTO blobs(sha256,mime,size,present,created_at) VALUES(?1,?2,?3,1,?4)
                 ON CONFLICT(sha256) DO UPDATE SET present=1",
            params![hash, mime, bytes.len() as i64, crate::storage::now_ms()],
        )
        .map_err(sql)?;
    }
    Ok(())
}

struct ImportPlan {
    names: HashMap<(Option<String>, String), String>,
    folders: HashMap<PathBuf, String>,
    targets: HashMap<PathBuf, String>,
    pages: Vec<ImportPage>,
    parent: Option<String>,
}

impl ImportPlan {
    fn page(&mut self, path: &Path, is_file: bool) -> Result<String> {
        if let Some(id) = self.folders.get(path) {
            return Ok(id.clone());
        }
        let directory = path.parent().filter(|path| !path.as_os_str().is_empty());
        let parent = match directory {
            Some(path) => Some(self.page(path, false)?),
            None => self.parent.clone(),
        };
        let title = if is_file {
            path.file_stem()
        } else {
            path.file_name()
        }
        .and_then(|name| name.to_str())
        .filter(|name| !name.trim().is_empty())
        .ok_or_else(|| invalid("invalid Markdown page name"))?
        .to_owned();
        let existing = self.names.remove(&(parent.clone(), title.clone()));
        let overwrite = existing.is_some();
        let id = existing.unwrap_or_else(|| Ulid::new().to_string());
        self.pages.push(ImportPage {
            id: id.clone(),
            parent,
            title,
            existing: overwrite,
            document: None,
        });
        let folder = if is_file {
            path.with_extension("")
        } else {
            path.to_path_buf()
        };
        self.folders.entry(folder).or_insert_with(|| id.clone());
        Ok(id)
    }
}

fn markdown_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown"))
}

fn safe_relative(value: &str) -> Result<PathBuf> {
    if value.contains(['\\', ':', '\0']) || value.starts_with('/') {
        return Err(invalid("unsafe relative import path"));
    }
    let mut path = PathBuf::new();
    for component in value
        .split('/')
        .filter(|value| !value.is_empty() && *value != ".")
    {
        if component == ".." {
            return Err(invalid("unsafe relative import path"));
        }
        path.push(component);
    }
    if path.as_os_str().is_empty() || path.components().count() > MAX_DEPTH {
        return Err(invalid("invalid relative import path"));
    }
    Ok(path)
}

fn read_bounded<R: Read>(file: R) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(MAX_FILE + 1)
        .read_to_end(&mut bytes)
        .map_err(map_io)?;
    if bytes.len() as u64 > MAX_FILE {
        return Err(invalid("import file exceeds size limit"));
    }
    Ok(bytes)
}

fn add_input(files: &mut Files, total: &mut usize, path: PathBuf, bytes: Vec<u8>) -> Result<()> {
    *total = total.saturating_add(bytes.len());
    if files.len() >= MAX_FILES || *total > MAX_TOTAL || files.contains_key(&path) {
        return Err(invalid("duplicate path or import exceeds limits"));
    }
    files.insert(path, bytes);
    Ok(())
}

fn read_input(path: &Path, wolai: bool) -> Result<(Files, Option<PathBuf>)> {
    let mut files = Files::new();
    let mut total = 0;
    let metadata = fs::symlink_metadata(path).map_err(map_io)?;
    if metadata.is_dir() {
        read_directory(path, &mut files, &mut total, wolai)?;
        return Ok((files, None));
    }
    if !metadata.is_file() {
        return Err(invalid("import source must be a regular file or folder"));
    }
    if path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
    {
        let mut archive = zip::ZipArchive::new(File::open(path).map_err(map_io)?)
            .map_err(|_| invalid("invalid ZIP archive"))?;
        if archive.len() > MAX_FILES {
            return Err(invalid("ZIP archive exceeds entry limit"));
        }
        for index in 0..archive.len() {
            let mut entry = archive
                .by_index(index)
                .map_err(|_| invalid("invalid ZIP entry"))?;
            let name = entry
                .name()
                .map_err(|_| invalid("invalid ZIP name"))?
                .into_owned();
            let relative = safe_relative(&name)?;
            if wolai {
                validate_wolai_path_encoding(&name)?;
            }
            if entry.is_symlink() {
                return Err(invalid("ZIP symbolic links are unsupported"));
            }
            if entry.is_file() {
                if entry.size() > MAX_FILE {
                    return Err(invalid("ZIP entry exceeds size limit"));
                }
                add_input(&mut files, &mut total, relative, read_bounded(&mut entry)?)?;
            }
        }
        return Ok((files, None));
    }
    if !(markdown_path(path) || wolai && (html_path(path) || extension_is(path, "json"))) {
        let message = if wolai {
            "wolai source must be a JSON, Markdown or HTML file, a folder, or ZIP"
        } else {
            "import source must be Markdown, a folder, or ZIP"
        };
        return Err(invalid(message));
    }
    let selected = PathBuf::from(
        path.file_name()
            .ok_or_else(|| invalid("invalid file name"))?,
    );
    add_input(
        &mut files,
        &mut total,
        selected.clone(),
        read_bounded(File::open(path).map_err(map_io)?)?,
    )?;
    Ok((files, Some(selected)))
}

fn read_directory(root: &Path, files: &mut Files, total: &mut usize, wolai: bool) -> Result<()> {
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(dir).map_err(map_io)? {
            let entry = entry.map_err(map_io)?;
            let path = entry.path();
            let kind = entry.file_type().map_err(map_io)?;
            let relative = path
                .strip_prefix(root)
                .map_err(|_| invalid("import path escapes folder"))?;
            if relative.components().count() > MAX_DEPTH {
                return Err(invalid("import folder exceeds depth limit"));
            }
            if wolai {
                validate_wolai_path_encoding(
                    relative
                        .to_str()
                        .ok_or_else(|| invalid("invalid import path encoding"))?,
                )?;
                if kind.is_symlink() {
                    return Err(invalid("import entry is a symbolic link"));
                }
            }
            if kind.is_dir() {
                pending.push(path);
            } else if kind.is_file() {
                add_input(
                    files,
                    total,
                    relative.to_path_buf(),
                    read_bounded(File::open(&path).map_err(map_io)?)?,
                )?;
            }
        }
    }
    Ok(())
}

type ImportedBlobs = HashMap<String, (PathBuf, String)>;

struct MarkdownReader<'a> {
    path: &'a Path,
    source_root: Option<&'a Path>,
    files: &'a mut Files,
    targets: &'a HashMap<PathBuf, String>,
    wolai_targets: Option<&'a HashMap<String, String>>,
    blobs: &'a mut ImportedBlobs,
    warnings: &'a mut Vec<String>,
}

impl MarkdownReader<'_> {
    fn parse(&mut self, source: &str) -> Result<Vec<DocumentNode>> {
        let mut events = pulldown_cmark::Parser::new_ext(source, crate::export::markdown_options());
        self.children(&mut events, 0).map(normalize_blocks)
    }

    fn children<'a>(
        &mut self,
        events: &mut impl Iterator<Item = Event<'a>>,
        depth: usize,
    ) -> Result<Vec<DocumentNode>> {
        if depth > MAX_DEPTH {
            return Err(invalid("Markdown nesting exceeds depth limit"));
        }
        let mut nodes = Vec::new();
        while let Some(event) = events.next() {
            match event {
                Event::End(_) => break,
                Event::Start(tag) => {
                    let children = self.children(events, depth + 1)?;
                    nodes.extend(self.tag(tag, children, depth + 1)?);
                }
                Event::Text(value) | Event::Html(value) => {
                    nodes.push(DocumentNode::text(value.as_ref()))
                }
                Event::InlineHtml(value) => nodes.extend(inline_html(&value)),
                Event::Code(value) => nodes.push(marked_text(&value, "code", json!({}))),
                Event::InlineMath(value) => nodes.push(marked_text(
                    &value,
                    "math_inline",
                    json!({"source": value.as_ref()}),
                )),
                Event::DisplayMath(value) => nodes.push(math_block(value.trim())),
                Event::SoftBreak => nodes.push(DocumentNode::text(" ")),
                Event::HardBreak => nodes.push(DocumentNode::new("hard_break", Vec::new())),
                Event::Rule => nodes.push(DocumentNode::new("horizontal_rule", Vec::new())),
                Event::TaskListMarker(checked) => nodes.push(
                    DocumentNode::new("import_task_marker", Vec::new())
                        .with_attrs(json!({"checked": checked})),
                ),
                _ => {}
            }
        }
        Ok(fold_inline_html(nodes))
    }

    fn tag(
        &mut self,
        tag: Tag<'_>,
        mut children: Vec<DocumentNode>,
        depth: usize,
    ) -> Result<Vec<DocumentNode>> {
        let node = match tag {
            Tag::Paragraph => return Ok(textblock("paragraph", children, json!({}))),
            Tag::Heading { level, .. } => {
                return Ok(textblock(
                    "heading",
                    children,
                    json!({"level": (level as u8).min(4)}),
                ))
            }
            Tag::Emphasis => return Ok(apply_mark(children, "italic", json!({}))),
            Tag::Strong => return Ok(apply_mark(children, "bold", json!({}))),
            Tag::Strikethrough => return Ok(apply_mark(children, "strike", json!({}))),
            Tag::BlockQuote(kind) => {
                let children = ensure_blocks(children);
                match kind {
                    Some(kind) => DocumentNode::new("callout", children)
                        .with_attrs(json!({"tone": alert_tone(kind)})),
                    None => DocumentNode::new("blockquote", children),
                }
            }
            Tag::CodeBlock(kind) => {
                let raw = node_text(&children);
                let source = raw.strip_suffix('\n').unwrap_or(&raw);
                let language = match &kind {
                    CodeBlockKind::Fenced(info) => {
                        info.split_whitespace().next().unwrap_or_default()
                    }
                    CodeBlockKind::Indented => "",
                };
                match language {
                    "mermaid" | "plantuml" => DocumentNode::new("diagram", Vec::new())
                        .with_attrs(json!({"engine": language, "source": source})),
                    _ => DocumentNode::new("code_block", vec![DocumentNode::text(source)])
                        .with_attrs(json!({"language": language})),
                }
            }
            Tag::List(order) => return Ok(lists(children, order)),
            Tag::Item => {
                let checked = children
                    .first()
                    .filter(|node| node.kind == "import_task_marker")
                    .map(|node| node.flag("checked"));
                if let Some(checked) = checked {
                    let blocks = ensure_blocks(children.drain(1..).collect());
                    DocumentNode::new("task_item", blocks).with_attrs(json!({"checked": checked}))
                } else {
                    DocumentNode::new("list_item", ensure_blocks(children))
                }
            }
            Tag::Table(_) => DocumentNode::new("table", children),
            Tag::TableHead => {
                for cell in &mut children {
                    cell.kind = "table_header".into();
                }
                DocumentNode::new("table_row", children)
            }
            Tag::TableRow => DocumentNode::new("table_row", children),
            Tag::TableCell => DocumentNode::new("table_cell", ensure_blocks(children)),
            Tag::Image { dest_url, .. } => self.image(&dest_url, &node_text(&children))?,
            Tag::Link {
                link_type,
                dest_url,
                title,
                ..
            } => {
                return self.link(
                    &dest_url,
                    &title,
                    matches!(link_type, LinkType::WikiLink { .. }),
                    children,
                )
            }
            Tag::HtmlBlock => return self.html_block(&node_text(&children), depth),
            _ => return Ok(children),
        };
        Ok(vec![node])
    }

    fn link(
        &mut self,
        destination: &str,
        title: &str,
        wiki: bool,
        children: Vec<DocumentNode>,
    ) -> Result<Vec<DocumentNode>> {
        let label = node_text(&children);
        let (url, anchor) = destination.split_once('#').unwrap_or((destination, ""));
        let relative = self.relative(url)?;
        let target = if url.is_empty() && destination.starts_with('#') {
            self.targets.get(self.path)
        } else {
            relative.as_ref().and_then(|path| {
                self.targets.get(path).or_else(|| {
                    wiki.then(|| {
                        self.targets
                            .get(&path.with_extension("md"))
                            .or_else(|| self.targets.get(&path.with_extension("markdown")))
                    })
                    .flatten()
                })
            })
        };
        let target = target.or_else(|| {
            let targets = self.wolai_targets?;
            let id = wolai_url_id(url).or_else(|| {
                let path = relative
                    .as_ref()
                    .filter(|path| markdown_path(path) || html_path(path))?;
                wolai_name(path.file_stem()?.to_str()?).1
            })?;
            targets.get(id)
        });
        if wiki || target.is_some() {
            let target = target.map_or(url, String::as_str);
            return Ok(apply_mark(
                children,
                "page_mention",
                json!({
                    "page_id": target, "label": label, "anchor": (!anchor.is_empty()).then_some(anchor),
                }),
            ));
        }
        if let Some(path) = relative.filter(|path| {
            !markdown_path(path) && !(self.wolai_targets.is_some() && html_path(path))
        }) {
            if let Some((hash, mime, size)) = self.resolve_asset(&path, url)? {
                let name = if label.is_empty() {
                    path.file_name()
                        .and_then(|name| name.to_str())
                        .unwrap_or("attachment")
                } else {
                    &label
                };
                return Ok(vec![DocumentNode::new("file_attachment", Vec::new())
                    .with_attrs(json!({
                        "id": hash, "name": name, "mime": mime, "size": size,
                    }))]);
            }
        }
        Ok(apply_mark(
            children,
            "link",
            json!({
                "href": destination, "title": (!title.is_empty()).then_some(title),
            }),
        ))
    }

    fn image(&mut self, destination: &str, alt: &str) -> Result<DocumentNode> {
        if let Some(path) = self.relative(destination.split('#').next().unwrap_or_default())? {
            if let Some((hash, _, _)) = self.resolve_asset(&path, destination)? {
                return Ok(DocumentNode::new("image", Vec::new())
                    .with_attrs(json!({"src": format!("cas:{hash}"), "alt": alt})));
            }
            self.warnings.push("未找到引用的本地图片".into());
        } else if self.wolai_targets.is_some() {
            // Preserve the URL without creating an external image in the editor.
            self.warnings.push(if destination.is_empty() {
                "wolai 图片缺少资源地址".into()
            } else {
                "wolai 远程图片已保留原始地址，未下载".into()
            });
        }
        let raw = json!({"src": destination, "alt": alt});
        Ok(DocumentNode::unknown("image", raw.to_string()))
    }

    fn relative(&self, url: &str) -> Result<Option<PathBuf>> {
        if self.wolai_targets.is_some() && !url.is_empty() && !url.contains(':') {
            validate_wolai_path_encoding(url)?;
        }
        resolve_relative(self.path, url)
    }

    fn resolve_asset(
        &mut self,
        path: &Path,
        destination: &str,
    ) -> Result<Option<(String, String, usize)>> {
        let asset = self.asset(path)?;
        if asset.is_some() || self.wolai_targets.is_none() {
            return Ok(asset);
        }
        match resolve_relative(
            Path::new(""),
            destination.split('#').next().unwrap_or_default(),
        )? {
            Some(root_path) if root_path != path => self.asset(&root_path),
            _ => Ok(None),
        }
    }

    fn asset(&mut self, path: &Path) -> Result<Option<(String, String, usize)>> {
        if let Some(root) = self.source_root.filter(|_| !self.files.contains_key(path)) {
            if let Some(bytes) = read_single_asset(root, path)? {
                let mut total = self.files.values().map(Vec::len).sum();
                add_input(self.files, &mut total, path.to_path_buf(), bytes)?;
            }
        }

        let Some(bytes) = self.files.get(path) else {
            return Ok(None);
        };
        let hash = crate::storage::sha256_hex(bytes);
        let mime = asset_mime(path, bytes);
        self.blobs
            .entry(hash.clone())
            .or_insert_with(|| (path.to_path_buf(), mime.clone()));
        Ok(Some((hash, mime, bytes.len())))
    }
}

fn resolve_relative(page: &Path, url: &str) -> Result<Option<PathBuf>> {
    if url.is_empty() {
        return Ok(None);
    }
    if url.starts_with("//") {
        return Err(invalid("unsafe relative import path"));
    }
    if let Some((scheme, _)) = url.split_once(':') {
        if ["http", "https", "mailto", "tel"]
            .iter()
            .any(|known| scheme.eq_ignore_ascii_case(known))
        {
            return Ok(None);
        }
        return Err(invalid("unsafe import URL scheme"));
    }
    let decoded = percent_encoding::percent_decode_str(url)
        .decode_utf8()
        .map_err(|_| invalid("invalid UTF-8 in import link"))?;
    let relative = safe_relative(&decoded)?;
    Ok(Some(
        page.parent()
            .unwrap_or_else(|| Path::new(""))
            .join(relative),
    ))
}

fn read_single_asset(root: &Path, relative: &Path) -> Result<Option<Vec<u8>>> {
    let root = root.canonicalize().map_err(map_io)?;
    let mut path = root.clone();
    for part in relative.components() {
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_symlink() => {
                return Err(invalid("import attachment is a symbolic link"))
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(map_io(error)),
        }
    }
    let metadata = fs::metadata(&path).map_err(map_io)?;
    if !metadata.is_file() {
        return Ok(None);
    }
    let canonical_path = path.canonicalize().map_err(map_io)?;
    if !canonical_path.starts_with(&root) {
        return Err(invalid("import attachment escapes folder"));
    }
    read_bounded(File::open(&path).map_err(map_io)?).map(Some)
}

fn asset_mime(path: &Path, bytes: &[u8]) -> String {
    if let Ok(format) = image::guess_format(bytes) {
        return format.to_mime_type().into();
    }
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("svg") => "image/svg+xml",
        Some("pdf") => "application/pdf",
        Some("zip") => "application/zip",
        Some("csv") => "text/csv",
        Some("txt") => "text/plain",
        _ => "application/octet-stream",
    }
    .into()
}

fn marked_text(value: &str, name: &str, mark: serde_json::Value) -> DocumentNode {
    let mut node = DocumentNode::text(value);
    node.marks.insert(name.into(), mark);
    node
}

fn apply_mark(
    mut nodes: Vec<DocumentNode>,
    name: &str,
    mark: serde_json::Value,
) -> Vec<DocumentNode> {
    for node in &mut nodes {
        if node.kind == "text" {
            node.marks.insert(name.into(), mark.clone());
        }
    }
    nodes
}

fn node_text(nodes: &[DocumentNode]) -> String {
    nodes.iter().map(DocumentNode::text_content).collect()
}

fn math_block(source: &str) -> DocumentNode {
    DocumentNode::new("math_block", Vec::new()).with_attrs(json!({"source": source}))
}

fn alert_tone(kind: BlockQuoteKind) -> &'static str {
    match kind {
        BlockQuoteKind::Note => "blue",
        BlockQuoteKind::Tip => "green",
        BlockQuoteKind::Important => "purple",
        BlockQuoteKind::Warning => "yellow",
        BlockQuoteKind::Caution => "red",
    }
}

fn lists(children: Vec<DocumentNode>, order: Option<u64>) -> Vec<DocumentNode> {
    let mut lists: Vec<DocumentNode> = Vec::new();
    for (index, item) in children.into_iter().enumerate() {
        let kind = match (item.kind.as_str(), order) {
            ("task_item", _) => "task_list",
            (_, Some(_)) => "ordered_list",
            _ => "bullet_list",
        };
        if let Some(list) = lists.last_mut().filter(|list| list.kind == kind) {
            list.children.push(item);
        } else {
            let mut list = DocumentNode::new(kind, vec![item]);
            if let Some(order) = order.filter(|_| kind == "ordered_list") {
                list = list.with_attrs(json!({"order": order.saturating_add(index as u64)}));
            }
            lists.push(list);
        }
    }
    lists
}

fn normalize_blocks(nodes: Vec<DocumentNode>) -> Vec<DocumentNode> {
    let mut stack: Vec<DocumentNode> = vec![DocumentNode::new("doc", Vec::new())];
    for mut node in nodes {
        match node.kind.as_str() {
            "import_details_open" => {
                stack.push(DocumentNode::new("toggle", node.children).with_attrs(json!(node.attrs)))
            }
            "import_details_close" => finish_details(&mut stack),
            _ => {
                if node.kind == "toggle" && node.children.is_empty() {
                    node.children
                        .push(DocumentNode::new("paragraph", Vec::new()));
                }
                if let Some(top) = stack.last_mut() {
                    top.children.push(node);
                }
            }
        }
    }
    while stack.len() > 1 {
        finish_details(&mut stack);
    }
    stack.pop().map_or_else(Vec::new, |root| {
        textblock("paragraph", root.children, json!({}))
    })
}

fn finish_details(stack: &mut Vec<DocumentNode>) {
    if stack.len() > 1 {
        if let Some(mut toggle) = stack.pop() {
            toggle.children = ensure_blocks(toggle.children);
            if let Some(parent) = stack.last_mut() {
                parent.children.push(toggle);
            }
        }
    }
}

fn ensure_blocks(nodes: Vec<DocumentNode>) -> Vec<DocumentNode> {
    let mut blocks = normalize_blocks(nodes);
    if blocks.is_empty() {
        blocks.push(DocumentNode::new("paragraph", Vec::new()));
    }
    blocks
}

fn textblock(kind: &str, nodes: Vec<DocumentNode>, attrs: serde_json::Value) -> Vec<DocumentNode> {
    let mut blocks = Vec::new();
    let mut inline = Vec::new();
    for node in nodes {
        if matches!(node.kind.as_str(), "text" | "hard_break") {
            inline.push(node);
        } else {
            if !inline.is_empty() {
                blocks.push(
                    DocumentNode::new(kind, std::mem::take(&mut inline)).with_attrs(attrs.clone()),
                );
            }
            blocks.push(node);
        }
    }
    if !inline.is_empty() {
        blocks.push(DocumentNode::new(kind, inline).with_attrs(attrs));
    }
    blocks
}

fn inline_html(value: &str) -> Vec<DocumentNode> {
    let trimmed = value.trim().to_ascii_lowercase();
    if matches!(trimmed.as_str(), "<br>" | "<br/>" | "<br />") {
        return vec![DocumentNode::new("hard_break", Vec::new())];
    }
    if let Some(tag) = trimmed
        .strip_prefix("</")
        .and_then(|tag| tag.strip_suffix('>'))
    {
        if matches!(tag, "u" | "span") {
            return vec![
                DocumentNode::new("import_mark_close", Vec::new()).with_attrs(json!({"tag": tag}))
            ];
        }
    }
    let fragment = scraper::Html::parse_fragment(value);
    if let Some(element) = fragment.root_element().child_elements().next() {
        let tag = element.value().name();
        if matches!(tag, "u" | "span") {
            return vec![DocumentNode::new("import_mark_open", Vec::new()).with_attrs(json!({
                "tag": tag, "text_color": element.attr("data-text-color"), "bg_color": element.attr("data-bg-color"),
            }))];
        }
    }
    vec![DocumentNode::text(value)]
}

fn fold_inline_html(nodes: Vec<DocumentNode>) -> Vec<DocumentNode> {
    let mut marks: Vec<DocumentNode> = Vec::new();
    let mut result = Vec::new();
    for mut node in nodes {
        match node.kind.as_str() {
            "import_mark_open" => marks.push(node),
            "import_mark_close" => {
                if let Some(index) = marks
                    .iter()
                    .rposition(|mark| mark.attr("tag") == node.attr("tag"))
                {
                    marks.remove(index);
                }
            }
            "text" => {
                for mark in &marks {
                    if mark.attr("tag") == "u" {
                        node.marks.insert("underline".into(), json!({}));
                    }
                    for name in ["text_color", "bg_color"] {
                        let color = mark.attr(name);
                        if !color.is_empty() {
                            node.marks.insert(name.into(), json!({"color": color}));
                        }
                    }
                }
                result.push(node);
            }
            _ => result.push(node),
        }
    }
    result
}

impl MarkdownReader<'_> {
    fn wolai_html(&mut self, source: &str) -> Result<Vec<DocumentNode>> {
        let doc = scraper::Html::parse_document(source);
        let body = doc
            .root_element()
            .child_elements()
            .find(|child| child.value().name() == "body");
        let children = self.html_children(body.unwrap_or_else(|| doc.root_element()), 0)?;
        Ok(normalize_blocks(children))
    }

    fn html_block(&mut self, raw: &str, depth: usize) -> Result<Vec<DocumentNode>> {
        if raw.trim().eq_ignore_ascii_case("</details>") {
            return Ok(vec![DocumentNode::new("import_details_close", Vec::new())]);
        }
        let fragment = scraper::Html::parse_fragment(raw);
        let mut nodes = self.html_children(fragment.root_element(), depth)?;
        if raw
            .trim_start()
            .to_ascii_lowercase()
            .starts_with("<details")
            && !raw.to_ascii_lowercase().contains("</details>")
        {
            if let Some(first) = nodes.first_mut().filter(|node| node.kind == "toggle") {
                first.kind = "import_details_open".into();
            }
        }
        if nodes.is_empty() {
            return Ok(vec![DocumentNode::unknown("html", raw)]);
        }
        Ok(nodes)
    }

    fn html_children(
        &mut self,
        element: scraper::ElementRef<'_>,
        depth: usize,
    ) -> Result<Vec<DocumentNode>> {
        let mut nodes = Vec::new();
        for child in element.children() {
            if let Some(element) = scraper::ElementRef::wrap(child) {
                nodes.extend(self.html_element(element, depth + 1)?);
            } else if let Some(value) = child.value().as_text() {
                let has_text = !value.trim().is_empty();
                let preserve_spacing =
                    !nodes.is_empty() && (self.wolai_targets.is_none() || !value.contains('\n'));
                if has_text || preserve_spacing {
                    nodes.push(DocumentNode::text(&**value));
                }
            } else if let Some(comment) = child.value().as_comment() {
                if let Some(attributes) = comment.trim().strip_prefix("lyo:unknown_block ") {
                    let xml = format!("<block {attributes}/>");
                    if let Ok(parsed) = roxmltree::Document::parse(&xml) {
                        let element = parsed.root_element();
                        if let (Some(kind), Some(raw)) =
                            (element.attribute("original_type"), element.attribute("raw"))
                        {
                            nodes.push(DocumentNode::unknown(kind, raw));
                        }
                    }
                }
            }
        }
        Ok(nodes)
    }

    fn html_element(
        &mut self,
        element: scraper::ElementRef<'_>,
        depth: usize,
    ) -> Result<Vec<DocumentNode>> {
        if depth > MAX_DEPTH {
            return Err(invalid("HTML nesting exceeds depth limit"));
        }
        let name = element.value().name();
        if matches!(name, "script" | "style" | "iframe" | "object" | "summary")
            || (self.wolai_targets.is_some()
                && element
                    .value()
                    .classes()
                    .any(|class| class == "wolai-toggle-summary"))
        {
            return Ok(Vec::new());
        }
        if self.wolai_targets.is_some() {
            if name == "pre" {
                let code = element
                    .child_elements()
                    .find(|child| child.value().name() == "code");
                let language = element
                    .attr("data-language")
                    .or_else(|| code.and_then(|child| child.attr("data-language")))
                    .or_else(|| {
                        code.and_then(|child| child.attr("class"))
                            .and_then(|classes| {
                                classes
                                    .split_ascii_whitespace()
                                    .find_map(|class| class.strip_prefix("language-"))
                            })
                    })
                    .unwrap_or_default();
                return Ok(vec![wolai_code(
                    language,
                    &element.text().collect::<String>(),
                )]);
            }
            if name == "input" && element.attr("type") == Some("checkbox") {
                return Ok(vec![DocumentNode::new("import_task_marker", Vec::new())
                    .with_attrs(
                        json!({"checked": element.attr("checked").is_some()}),
                    )]);
            }
        }
        let children = self.html_children(element, depth)?;
        if self.wolai_targets.is_some() {
            let classes = element.value().classes();
            if name == "wolai-callout" || classes.clone().any(|class| class == "wolai-callout") {
                let tone = html_color(
                    element,
                    "background-color",
                    &["data-color", "data-background"],
                );
                return Ok(vec![DocumentNode::new("callout", ensure_blocks(children))
                    .with_attrs(json!({"tone": tone}))]);
            }
            if name == "wolai-toggle" || classes.clone().any(|class| class == "wolai-toggle") {
                return Ok(vec![html_toggle(element, children)]);
            }
            if !matches!(name, "td" | "th" | "span") {
                let colors = [
                    (
                        "text_color",
                        html_color(element, "color", &["data-text-color"]),
                    ),
                    (
                        "bg_color",
                        html_color(element, "background-color", &["data-bg-color"]),
                    ),
                ];
                let mut children = children;
                for (mark, color) in colors {
                    if color != "default" {
                        mark_html_text(&mut children, mark, color);
                    }
                }
                return self.html_tag(element, children);
            }
        }
        self.html_tag(element, children)
    }

    fn html_tag(
        &mut self,
        element: scraper::ElementRef<'_>,
        children: Vec<DocumentNode>,
    ) -> Result<Vec<DocumentNode>> {
        let name = element.value().name();
        let node = match name {
            "details" if self.wolai_targets.is_some() => html_toggle(element, children),
            "details" => {
                let summary = element
                    .child_elements()
                    .find(|child| child.value().name() == "summary")
                    .map(|summary| summary.text().collect::<String>());
                let children = normalize_blocks(children);
                DocumentNode::new("toggle", children)
                    .with_attrs(json!({"summary": summary, "open": element.attr("open").is_some()}))
            }
            "table" => DocumentNode::new(
                "table",
                children
                    .into_iter()
                    .filter(|child| child.kind == "table_row")
                    .collect(),
            ),
            "tr" => DocumentNode::new(
                "table_row",
                children
                    .into_iter()
                    .filter(|child| matches!(child.kind.as_str(), "table_cell" | "table_header"))
                    .collect(),
            ),
            "td" | "th" => {
                let span = |name| {
                    element
                        .attr(name)
                        .and_then(|value| value.parse::<u64>().ok())
                        .unwrap_or(1)
                        .clamp(1, 256)
                };
                let kind = if name == "th" {
                    "table_header"
                } else {
                    "table_cell"
                };
                let mut cell = DocumentNode::new(kind, ensure_blocks(children)).with_attrs(json!({
                    "colspan": span("colspan"), "rowspan": span("rowspan"),
                }));
                if self.wolai_targets.is_some() && kind == "table_cell" {
                    let color = html_color(
                        element,
                        "background-color",
                        &["data-background", "data-bg-color"],
                    );
                    cell.attrs.insert("background".into(), color.into());
                } else if let Some(background) = element.attr("data-background") {
                    cell.attrs.insert("background".into(), background.into());
                }
                cell
            }
            "p" | "div" => return Ok(textblock("paragraph", children, json!({}))),
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                return Ok(textblock(
                    "heading",
                    children,
                    json!({"level": name.trim_start_matches('h').parse::<u8>().unwrap_or(1).min(4)}),
                ))
            }
            "strong" | "b" => return Ok(apply_mark(children, "bold", json!({}))),
            "em" | "i" => return Ok(apply_mark(children, "italic", json!({}))),
            "s" | "del" | "strike" => return Ok(apply_mark(children, "strike", json!({}))),
            "u" => return Ok(apply_mark(children, "underline", json!({}))),
            "code" => return Ok(apply_mark(children, "code", json!({}))),
            "a" => {
                return self.link(
                    element.attr("href").unwrap_or_default(),
                    element.attr("title").unwrap_or_default(),
                    false,
                    children,
                )
            }
            "img" => self.image(
                element.attr("src").unwrap_or_default(),
                element.attr("alt").unwrap_or_default(),
            )?,
            "span" if self.wolai_targets.is_some() => {
                let mut nodes = children;
                for (property, attribute, name) in [
                    ("color", "data-text-color", "text_color"),
                    ("background-color", "data-bg-color", "bg_color"),
                ] {
                    let color = html_color(element, property, &[attribute]);
                    if color != "default" {
                        mark_html_text(&mut nodes, name, color);
                    }
                }
                return Ok(nodes);
            }
            "span" => {
                let mut nodes = children;
                for (attribute, mark) in [
                    ("data-text-color", "text_color"),
                    ("data-bg-color", "bg_color"),
                ] {
                    if let Some(color) = element.attr(attribute) {
                        nodes = apply_mark(nodes, mark, json!({"color": color}));
                    }
                }
                return Ok(nodes);
            }
            "br" => DocumentNode::new("hard_break", Vec::new()),
            "hr" => DocumentNode::new("horizontal_rule", Vec::new()),
            "ul" | "ol" => {
                return Ok(lists(
                    children
                        .into_iter()
                        .filter(|child| matches!(child.kind.as_str(), "list_item" | "task_item"))
                        .collect(),
                    (name == "ol").then(|| {
                        element
                            .attr("start")
                            .and_then(|value| value.parse().ok())
                            .unwrap_or(1)
                    }),
                ))
            }
            "li" if self.wolai_targets.is_some() => {
                let mut children = children;
                if let Some(checked) = take_task_marker(&mut children) {
                    DocumentNode::new("task_item", ensure_blocks(children))
                        .with_attrs(json!({"checked": checked}))
                } else {
                    DocumentNode::new("list_item", ensure_blocks(children))
                }
            }
            "li" => DocumentNode::new("list_item", ensure_blocks(children)),
            "pre" => DocumentNode::new(
                "code_block",
                vec![DocumentNode::text(element.text().collect::<String>())],
            ),
            "blockquote" => DocumentNode::new("blockquote", ensure_blocks(children)),
            _ => return Ok(children),
        };
        Ok(vec![node])
    }
}

const WOLAI_META_PREFIX: &str = "import:wolai:";

fn html_path(path: &Path) -> bool {
    extension_is(path, "html") || extension_is(path, "htm")
}

fn extension_is(path: &Path, extension: &str) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| value.eq_ignore_ascii_case(extension))
}

fn validate_wolai_path_encoding(path: &str) -> Result<()> {
    let mut decoded = std::borrow::Cow::Borrowed(path);
    for _ in 0..MAX_DEPTH {
        safe_relative(&decoded)?;
        let next = percent_encoding::percent_decode_str(&decoded)
            .decode_utf8()
            .map_err(|_| invalid("invalid UTF-8 in import path"))?;
        if next == decoded {
            return Ok(());
        }
        decoded = std::borrow::Cow::Owned(next.into_owned());
    }
    Err(invalid("import path exceeds encoding depth limit"))
}

fn wolai_url_id(url: &str) -> Option<&str> {
    let path = url
        .strip_prefix("https://www.wolai.com/")
        .or_else(|| url.strip_prefix("https://wolai.com/"))?;
    path.split(['/', '?']).next().filter(|id| !id.is_empty())
}

struct WolaiPage {
    title: String,
    parent: Option<String>,
    body: WolaiBody,
}

enum WolaiBody {
    Blocks,
    File(PathBuf),
    Folder,
}

#[derive(Default)]
struct WolaiSource {
    pages: HashMap<String, WolaiPage>,
    order: Vec<String>,
    paths: HashMap<PathBuf, String>,
    blocks: Option<WolaiBlocks>,
}

impl WolaiSource {
    fn add_page(&mut self, id: String, page: WolaiPage) {
        use std::collections::hash_map::Entry;
        match self.pages.entry(id.clone()) {
            Entry::Occupied(mut entry) => {
                if matches!(&page.body, WolaiBody::File(path) if html_path(path)) {
                    entry.insert(page);
                }
            }
            Entry::Vacant(entry) => {
                self.order.push(id);
                entry.insert(page);
            }
        }
    }

    fn ordered_pages(&self) -> Result<Vec<&str>> {
        fn visit<'a>(
            source: &'a WolaiSource,
            id: &'a str,
            active: &mut HashSet<&'a str>,
            ordered: &mut Vec<&'a str>,
            done: &mut HashSet<&'a str>,
        ) -> Result<()> {
            if done.contains(id) {
                return Ok(());
            }
            if active.len() >= MAX_DEPTH || !active.insert(id) {
                return Err(invalid("cyclic or deeply nested wolai page hierarchy"));
            }
            let page = source.pages.get(id).ok_or(CoreError::NotFound)?;
            if let Some(parent) = page
                .parent
                .as_deref()
                .filter(|id| source.pages.contains_key(*id))
            {
                visit(source, parent, active, ordered, done)?;
            }
            active.remove(id);
            done.insert(id);
            ordered.push(id);
            Ok(())
        }

        let mut ordered = Vec::new();
        let mut active = HashSet::new();
        let mut done = HashSet::new();
        for id in &self.order {
            visit(self, id, &mut active, &mut ordered, &mut done)?;
        }
        Ok(ordered)
    }

    fn from_files(files: &Files) -> Result<Self> {
        let mut source = Self::default();
        let mut paths: Vec<_> = files
            .keys()
            .filter(|path| (markdown_path(path) || html_path(path)) && !in_asset_folder(path))
            .collect();
        paths.sort_by_key(|path| path.components().count());
        let mut folders = HashMap::new();
        for path in &paths {
            let stem = path
                .file_stem()
                .and_then(|name| name.to_str())
                .ok_or_else(|| invalid("invalid wolai page name"))?;
            let (title, suffix) = wolai_name(stem);
            let html = !markdown_path(path);
            let identity = if let Some(id) = suffix {
                id.to_owned()
            } else if html {
                let bytes = files.get(*path).ok_or(CoreError::NotFound)?;
                let html = std::str::from_utf8(bytes).map_err(|_| invalid("HTML is not UTF-8"))?;
                wolai_html_id(html).unwrap_or_else(|| path_id(path))
            } else {
                path_id(path)
            };
            folders.insert(path.with_extension(""), identity.clone());
            source.paths.insert((*path).clone(), identity.clone());
            source.add_page(
                identity,
                WolaiPage {
                    title: title.into(),
                    parent: None,
                    body: WolaiBody::File((*path).clone()),
                },
            );
        }
        for path in &paths {
            let id = source
                .paths
                .get(*path)
                .cloned()
                .ok_or(CoreError::NotFound)?;
            if !matches!(source.pages.get(&id).map(|page| &page.body), Some(WolaiBody::File(file)) if file == *path)
            {
                continue;
            }
            let parent = source.folder(&mut folders, path.parent())?;
            source.pages.get_mut(&id).ok_or(CoreError::NotFound)?.parent = parent;
        }
        Ok(source)
    }

    fn folder(
        &mut self,
        folders: &mut HashMap<PathBuf, String>,
        path: Option<&Path>,
    ) -> Result<Option<String>> {
        let Some(path) = path.filter(|path| !path.as_os_str().is_empty()) else {
            return Ok(None);
        };
        if let Some(id) = folders.get(path) {
            return Ok(Some(id.clone()));
        }
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| invalid("invalid wolai folder name"))?;
        let (title, suffix) = wolai_name(name);
        let id = suffix.map_or_else(|| path_id(path), str::to_owned);
        let parent = self.folder(folders, path.parent())?;
        folders.insert(path.to_path_buf(), id.clone());
        self.add_page(
            id.clone(),
            WolaiPage {
                title: title.into(),
                parent,
                body: WolaiBody::Folder,
            },
        );
        Ok(Some(id))
    }
}

fn in_asset_folder(path: &Path) -> bool {
    path.ancestors()
        .skip(1)
        .filter_map(Path::file_name)
        .any(|part| {
            matches!(
                part.to_str(),
                Some("media" | "assets" | "images" | "__MACOSX")
            )
        })
}

fn wolai_name(stem: &str) -> (&str, Option<&str>) {
    if let Some((title, suffix)) = stem.rsplit_once(char::is_whitespace) {
        if !title.trim().is_empty() && looks_like_wolai_id(suffix) {
            return (title.trim(), Some(suffix));
        }
    }
    (stem.trim(), None)
}

fn looks_like_wolai_id(value: &str) -> bool {
    (16..=64).contains(&value.len())
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

fn wolai_html_id(source: &str) -> Option<String> {
    let document = scraper::Html::parse_document(source);
    let root = document.root_element();
    let mut elements = std::iter::once(root).chain(root.descendent_elements());
    elements
        .find_map(|element| {
            let root_like = matches!(
                element.value().name(),
                "html" | "body" | "main" | "article" | "h1"
            );
            let id = element
                .attr("data-page-id")
                .or_else(|| element.attr("data-block-id").filter(|_| root_like))
                .or_else(|| {
                    element
                        .attr("id")
                        .filter(|id| root_like && looks_like_wolai_id(id))
                })?;
            valid_wolai_id(id).then(|| id.to_owned())
        })
        .or_else(|| {
            root.descendent_elements()
                .filter_map(|element| element.attr("data-block-id"))
                .find(|id| valid_wolai_id(id))
                .map(str::to_owned)
        })
}

fn path_id(path: &Path) -> String {
    // Public export paths use slash separators on every platform.
    let normalized = path
        .components()
        .map(|part| part.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/");
    format!("path:{}", crate::storage::sha256_hex(normalized.as_bytes()))
}

fn valid_wolai_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
}

impl VaultStorage {
    pub fn import_wolai_path(
        &self,
        source_path: &Path,
        parent_id: Option<&str>,
        blobs_root: &Path,
    ) -> Result<ImportReport> {
        let (mut files, selected) = read_input(source_path, true)?;
        let source_root = selected
            .as_ref()
            .map(|_| {
                source_path
                    .parent()
                    .filter(|parent| !parent.as_os_str().is_empty())
                    .unwrap_or_else(|| Path::new("."))
                    .canonicalize()
                    .map_err(map_io)
            })
            .transpose()?;
        if let Some(path) = &selected {
            validate_wolai_path_encoding(
                path.to_str()
                    .ok_or_else(|| invalid("invalid import path encoding"))?,
            )?;
        }
        let mut manifests = files.keys().filter(|path| {
            if let Some(selected) = &selected {
                *path == selected && extension_is(path, "json")
            } else {
                matches!(
                    path.file_name().and_then(|name| name.to_str()),
                    Some("blocks.json" | "wolai-blocks.json")
                ) && !in_asset_folder(path)
            }
        });
        let source = if let Some(manifest) = manifests.next().cloned() {
            if manifests.next().is_some() {
                return Err(invalid("multiple wolai block manifests"));
            }
            let bytes = files.remove(&manifest).ok_or(CoreError::NotFound)?;
            WolaiBlocks::read(&bytes, manifest)?
        } else {
            WolaiSource::from_files(&files)?
        };
        let mut report = ImportReport::default();
        let order = source.ordered_pages()?;
        if order.is_empty() {
            report.warnings.push("未找到 wolai 页面".into());
            return Ok(report);
        }
        let tx = rusqlite::Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)
            .map_err(sql)?;
        if let Some(id) = parent_id {
            if !self.list_tree()?.iter().any(|page| page.doc_id == id) {
                return Err(CoreError::NotFound);
            }
        }
        let mut ids = wolai_mappings(&tx)?;
        let mut existing = HashSet::new();
        for id in &order {
            if ids.contains_key(*id) {
                existing.insert(*id);
            } else {
                ids.insert((*id).into(), Ulid::new().to_string());
            }
        }
        if parent_id.is_some_and(|parent| {
            order
                .iter()
                .any(|id| ids.get(*id).is_some_and(|id| id == parent))
        }) {
            return Err(invalid("wolai import parent is part of the import"));
        }
        let paths = source
            .paths
            .iter()
            .filter_map(|(path, id)| Some((path.clone(), ids.get(id)?.clone())))
            .collect();
        let mut blobs = ImportedBlobs::new();
        let mut pages = Vec::with_capacity(order.len());
        let mut consumed = HashSet::new();
        for id in &order {
            let page = source.pages.get(*id).ok_or(CoreError::NotFound)?;
            let doc_id = ids.get(*id).ok_or(CoreError::NotFound)?;
            let parent = page
                .parent
                .as_ref()
                .and_then(|parent| ids.get(parent))
                .map(String::as_str)
                .or(parent_id);
            let path = match &page.body {
                WolaiBody::File(path) => path.as_path(),
                WolaiBody::Blocks => source
                    .blocks
                    .as_ref()
                    .ok_or(CoreError::NotFound)?
                    .manifest
                    .as_path(),
                WolaiBody::Folder => Path::new(""),
            };
            let bytes = if matches!(page.body, WolaiBody::File(_)) {
                consumed.insert(path);
                Some(files.remove(path).ok_or(CoreError::NotFound)?)
            } else {
                None
            };
            let mut reader = MarkdownReader {
                path,
                source_root: source_root.as_deref(),
                files: &mut files,
                targets: &paths,
                wolai_targets: Some(&ids),
                blobs: &mut blobs,
                warnings: &mut report.warnings,
            };
            let document = match (&page.body, bytes) {
                (WolaiBody::File(_), Some(bytes)) => {
                    let text = std::str::from_utf8(&bytes)
                        .map_err(|_| invalid("wolai page is not UTF-8"))?;
                    let children = if markdown_path(path) {
                        reader.parse(text)?
                    } else {
                        reader.wolai_html(text)?
                    };
                    Some(DocumentNode::new("doc", children))
                }
                (WolaiBody::Blocks, _) => {
                    let blocks = source.blocks.as_ref().ok_or(CoreError::NotFound)?;
                    Some(DocumentNode::new(
                        "doc",
                        blocks.children(&mut reader, id, 0)?,
                    ))
                }
                _ => None,
            };
            if !matches!(page.body, WolaiBody::Folder) {
                report.created_doc_ids.push(doc_id.clone());
            }
            pages.push(ImportPage {
                id: doc_id.clone(),
                parent: parent.map(str::to_owned),
                title: page.title.clone(),
                existing: existing.contains(id),
                document,
            });
            tx.execute(
                "INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                params![format!("{WOLAI_META_PREFIX}{id}"), doc_id],
            ).map_err(sql)?;
        }
        self.persist_import(&tx, parent_id, &pages, true)?;
        persist_import_blobs(&tx, blobs_root, &files, &blobs)?;
        tx.commit().map_err(sql)?;
        report.imported_pages = report.created_doc_ids.len();
        report.imported_blobs = blobs.len();
        let referenced: HashSet<_> = blobs.values().map(|(path, _)| path).collect();
        if selected.is_none() {
            report.skipped_files = files
                .keys()
                .filter(|path| !consumed.contains(path.as_path()) && !referenced.contains(path))
                .map(|path| path.to_string_lossy().into_owned())
                .collect();
        }
        Ok(report)
    }
}

fn wolai_mappings(tx: &rusqlite::Transaction<'_>) -> Result<HashMap<String, String>> {
    let mut statement = tx.prepare(
        "SELECT meta.key, docs.doc_id FROM meta JOIN docs ON docs.doc_id=CAST(meta.value AS TEXT)
         WHERE meta.key GLOB 'import:wolai:*' AND docs.kind='page'",
    ).map_err(sql)?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(sql)?;
    let mut ids = HashMap::new();
    for row in rows {
        let (key, id) = row.map_err(sql)?;
        if let Some(key) = key.strip_prefix(WOLAI_META_PREFIX) {
            ids.insert(key.into(), id);
        }
    }
    Ok(ids)
}

struct WolaiBlocks {
    manifest: PathBuf,
    records: HashMap<String, Value>,
    children: HashMap<String, Vec<String>>,
    owners: HashMap<String, String>,
}

impl WolaiBlocks {
    fn read(bytes: &[u8], manifest: PathBuf) -> Result<WolaiSource> {
        let source: Value =
            serde_json::from_slice(bytes).map_err(|_| invalid("invalid wolai block JSON"))?;
        let records = source
            .get("blocks")
            .filter(|value| value.is_array() || value.is_object())
            .unwrap_or(&source);
        let mut blocks = Self {
            manifest,
            records: HashMap::new(),
            children: HashMap::new(),
            owners: HashMap::new(),
        };
        let mut order = Vec::new();
        let entries: Box<dyn Iterator<Item = (Option<&str>, &Value)>> = match records {
            Value::Array(blocks) => Box::new(blocks.iter().map(|value| (None, value))),
            Value::Object(blocks) => {
                Box::new(blocks.iter().map(|(id, value)| (Some(id.as_str()), value)))
            }
            _ => return Err(invalid("invalid wolai block collection")),
        };
        for (key, record) in entries {
            let id = field(record, "id")
                .as_str()
                .or(key)
                .filter(|id| valid_wolai_id(id))
                .ok_or_else(|| invalid("invalid wolai block identity"))?;
            if field(record, "type").as_str().is_none()
                || blocks.records.insert(id.into(), record.clone()).is_some()
            {
                return Err(invalid("invalid or duplicate wolai block"));
            }
            order.push(id.to_owned());
        }

        let mut parents = HashMap::new();
        for id in &order {
            let record = blocks.records.get(id).ok_or(CoreError::NotFound)?;
            if let Some(children) = field(record, "sub_nodes").as_array() {
                for child in children.iter().filter_map(wolai_reference) {
                    if blocks.records.contains_key(child) && !parents.contains_key(child) {
                        parents.insert(child, id.as_str());
                        blocks
                            .children
                            .entry(id.clone())
                            .or_default()
                            .push(child.into());
                    }
                }
            }
        }
        let mut source = WolaiSource::default();
        for id in &order {
            let record = blocks.records.get(id).ok_or(CoreError::NotFound)?;
            let explicit = field(record, "parent_id")
                .as_str()
                .filter(|parent| valid_wolai_id(parent) && *parent != id);
            let owner = field(record, "page_id")
                .as_str()
                .filter(|owner| valid_wolai_id(owner) && *owner != id);
            let listed = parents.get(id.as_str()).copied();
            if block_type(record) == "page" {
                // Workspace IDs are foreign to the page tree.
                let explicit =
                    explicit.filter(|_| field(record, "parent_type").as_str() != Some("workspace"));
                let parent = explicit
                    .or(listed)
                    .and_then(|parent| match blocks.records.get(parent) {
                        Some(block) if block_type(block) != "page" => {
                            field(block, "page_id").as_str().or(owner)
                        }
                        _ => Some(parent),
                    })
                    .or(owner)
                    .filter(|parent| *parent != id);
                let title = rich_plain(attribute(record, &["title", "text", "content"]));
                source.add_page(
                    id.clone(),
                    WolaiPage {
                        title: if title.trim().is_empty() {
                            "未命名页面".into()
                        } else {
                            title
                        },
                        parent: parent.map(str::to_owned),
                        body: WolaiBody::Blocks,
                    },
                );
            } else {
                if let Some(owner) = owner {
                    blocks.owners.insert(id.clone(), owner.into());
                }
                if listed.is_none() {
                    if let Some(parent) = explicit
                        .filter(|parent| blocks.records.contains_key(*parent))
                        .or(owner)
                    {
                        parents.insert(id.as_str(), parent);
                        blocks
                            .children
                            .entry(parent.into())
                            .or_default()
                            .push(id.clone());
                    }
                }
            }
        }
        for id in &order {
            if blocks.owners.contains_key(id) || source.pages.contains_key(id) {
                continue;
            }
            let mut cursor = id.as_str();
            for _ in 0..MAX_DEPTH {
                let Some(parent) = parents.get(cursor).copied() else {
                    break;
                };
                if source.pages.contains_key(parent) {
                    blocks.owners.insert(id.clone(), parent.into());
                    break;
                }
                cursor = parent;
            }
        }
        source.blocks = Some(blocks);
        Ok(source)
    }

    fn children(
        &self,
        reader: &mut MarkdownReader<'_>,
        parent: &str,
        depth: usize,
    ) -> Result<Vec<DocumentNode>> {
        if depth > MAX_DEPTH {
            return Err(invalid("wolai block nesting exceeds depth limit"));
        }
        let mut nodes = Vec::new();
        for id in self.children.get(parent).into_iter().flatten() {
            let record = self.records.get(id).ok_or(CoreError::NotFound)?;
            if block_type(record) == "page" {
                continue;
            }
            nodes.extend(self.convert(reader, id, record, depth + 1)?);
        }
        let mut grouped: Vec<DocumentNode> = Vec::new();
        for node in nodes {
            if matches!(
                node.kind.as_str(),
                "bullet_list" | "ordered_list" | "task_list"
            ) {
                if let Some(previous) = grouped
                    .last_mut()
                    .filter(|previous| previous.kind == node.kind)
                {
                    previous.children.extend(node.children);
                    continue;
                }
            }
            grouped.push(node);
        }
        Ok(grouped)
    }

    fn convert(
        &self,
        reader: &mut MarkdownReader<'_>,
        id: &str,
        record: &Value,
        depth: usize,
    ) -> Result<Vec<DocumentNode>> {
        let kind = block_type(record);
        let value = attribute(record, &["text", "content", "title", "rich_text"]);
        let inline = if matches!(
            kind,
            "text"
                | "heading"
                | "bull_list"
                | "enum_list"
                | "todo_list"
                | "quote"
                | "callout"
                | "column_list"
                | "column"
        ) {
            self.inline(reader, value)?
        } else {
            Vec::new()
        };
        let mut children = self.children(reader, id, depth)?;
        let paragraph = || DocumentNode::new("paragraph", inline.clone());
        let mut body = || {
            if !inline.is_empty() {
                children.insert(0, paragraph());
            }
            ensure_blocks(std::mem::take(&mut children))
        };
        let node = match kind {
            "text" => paragraph(),
            "heading" => DocumentNode::new("heading", inline.clone()).with_attrs(
                json!({"level": integer(attribute(record, &["level"]), 1).clamp(1, 4)}),
            ),
            "bull_list" | "enum_list" | "todo_list" => {
                let item = if kind == "todo_list" {
                    DocumentNode::new("task_item", body())
                        .with_attrs(json!({"checked": flag(attribute(record, &["checked"]))}))
                } else {
                    DocumentNode::new("list_item", body())
                };
                let order = (kind == "enum_list")
                    .then(|| integer(attribute(record, &["order", "start"]), 1));
                return Ok(lists(vec![item], order));
            }
            "toggle_list" => DocumentNode::new(
                "toggle",
                ensure_blocks(std::mem::take(&mut children)),
            )
            .with_attrs(json!({
                "summary": rich_plain(attribute(record, &["summary", "title", "text", "content"])),
                "open": flag(attribute(record, &["open"])),
            })),
            "quote" => DocumentNode::new("blockquote", body()),
            "callout" => DocumentNode::new("callout", body()).with_attrs(json!({
                "tone": semantic_color(string(attribute(record, &["color", "background"]))),
            })),
            "code" | "mermaid" | "plantuml" => {
                let language = if kind == "code" {
                    string(attribute(record, &["language", "lang"]))
                } else {
                    kind
                };
                let source = attr_text(record, &["source", "code", "text", "content"]);
                wolai_code(language, &source)
            }
            "divider" => DocumentNode::new("horizontal_rule", Vec::new()),
            "image" => {
                let src = string(attribute(record, &["src", "url", "path"]));
                let alt = attr_text(record, &["alt", "name", "title"]);
                let mut image = reader.image(src, &alt)?;
                if image.kind == "unknown_block" {
                    image = DocumentNode::unknown("image", record.to_string());
                }
                image
            }
            "file" => {
                let src = string(attribute(record, &["src", "url", "path"]));
                let name = attr_text(record, &["name", "filename", "title"]);
                match reader.relative(src)? {
                    Some(path) => match reader.resolve_asset(&path, src)? {
                        Some((hash, mime, size)) => {
                            DocumentNode::new("file_attachment", Vec::new()).with_attrs(
                                json!({"id": hash, "name": name, "mime": mime, "size": size}),
                            )
                        }
                        None => {
                            reader.warnings.push("未找到 wolai 本地附件".into());
                            DocumentNode::unknown(kind, record.to_string())
                        }
                    },
                    None => {
                        reader
                            .warnings
                            .push("wolai 附件已保留原始地址，未下载".into());
                        DocumentNode::unknown(kind, record.to_string())
                    }
                }
            }
            "simple_table" | "table" => {
                if let Some(rows) = attribute(record, &["rows"]).as_array() {
                    children = rows
                        .iter()
                        .map(|row| self.table_row(reader, row))
                        .collect::<Result<_>>()?;
                }
                children.retain(|row| row.kind == "table_row");
                if children.is_empty() {
                    reader.warnings.push("wolai 表格缺少可导入的行".into());
                    DocumentNode::unknown(kind, record.to_string())
                } else {
                    DocumentNode::new("table", std::mem::take(&mut children))
                }
            }
            "table_row" | "simple_table_row" => {
                if children.is_empty() {
                    self.table_row(reader, record)?
                } else {
                    DocumentNode::new("table_row", std::mem::take(&mut children))
                }
            }
            "table_cell" | "simple_table_cell" | "table_header" => {
                self.table_cell(reader, record, std::mem::take(&mut children))?
            }
            "block_equation" => math_block(&attr_text(
                record,
                &["source", "latex", "equation", "text", "content"],
            )),
            "column_list" | "column" => {
                if !inline.is_empty() {
                    children.insert(0, paragraph());
                }
                return Ok(children);
            }
            _ => {
                reader.warnings.push("已保留未支持的 wolai 块".into());
                DocumentNode::unknown(kind, record.to_string())
            }
        };
        if matches!(
            kind,
            "text"
                | "heading"
                | "divider"
                | "code"
                | "mermaid"
                | "plantuml"
                | "block_equation"
                | "image"
                | "file"
        ) || node.kind == "unknown_block"
        {
            children.insert(0, node);
            Ok(children)
        } else {
            Ok(vec![node])
        }
    }

    fn table_row(&self, reader: &mut MarkdownReader<'_>, row: &Value) -> Result<DocumentNode> {
        let cells = row
            .as_array()
            .or_else(|| attribute(row, &["cells"]).as_array());
        let mut nodes = Vec::new();
        for cell in cells.into_iter().flatten() {
            nodes.push(self.table_cell(reader, cell, Vec::new())?);
        }
        if nodes.is_empty() {
            nodes.push(DocumentNode::new("table_cell", ensure_blocks(Vec::new())));
        }
        Ok(DocumentNode::new("table_row", nodes))
    }

    fn table_cell(
        &self,
        reader: &mut MarkdownReader<'_>,
        cell: &Value,
        mut children: Vec<DocumentNode>,
    ) -> Result<DocumentNode> {
        let value = if cell.is_string() || cell.is_array() {
            cell
        } else {
            attribute(cell, &["text", "content", "title", "rich_text"])
        };
        let inline = self.inline(reader, value)?;
        if !inline.is_empty() {
            children.insert(0, DocumentNode::new("paragraph", inline));
        }
        let header = block_type(cell) == "table_header" || flag(attribute(cell, &["header"]));
        let kind = if header { "table_header" } else { "table_cell" };
        let mut node = DocumentNode::new(kind, ensure_blocks(children)).with_attrs(json!({
            "colspan": integer(attribute(cell, &["colspan"]), 1).clamp(1, 256),
            "rowspan": integer(attribute(cell, &["rowspan"]), 1).clamp(1, 256),
        }));
        if !header {
            node.attrs.insert(
                "background".into(),
                semantic_color(string(attribute(cell, &["background", "color"]))).into(),
            );
        }
        Ok(node)
    }

    fn inline(&self, reader: &mut MarkdownReader<'_>, value: &Value) -> Result<Vec<DocumentNode>> {
        let mut nodes = Vec::new();
        if let Some(text) = value.as_str() {
            if !text.is_empty() {
                nodes.push(DocumentNode::text(text));
            }
            return Ok(nodes);
        }
        for fragment in value.as_array().into_iter().flatten() {
            let parts = fragment.as_array();
            let label = fragment
                .as_str()
                .or_else(|| parts?.first()?.as_str())
                .unwrap_or_default();
            let mut node = DocumentNode::text(label);
            for rule in parts
                .and_then(|parts| parts.get(1))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let bare = rule.as_str();
                let rule = rule.as_array();
                let name = rule
                    .and_then(|parts| parts.first())
                    .and_then(Value::as_str)
                    .or(bare);
                let data = rule.and_then(|parts| parts.get(1)).unwrap_or(&Value::Null);
                let mark = match name.unwrap_or_default() {
                    "b" => ("bold", json!({})),
                    "i" => ("italic", json!({})),
                    "u" => ("underline", json!({})),
                    "s" => ("strike", json!({})),
                    "c" => ("code", json!({})),
                    "fc" => ("text_color", json!({"color": semantic_color(string(data))})),
                    "bc" => ("bg_color", json!({"color": semantic_color(string(data))})),
                    "e" => {
                        let source = string(data);
                        if node.text.is_empty() {
                            node.text = source.into();
                        }
                        ("math_inline", json!({"source": source}))
                    }
                    "a" => {
                        let href = string(data);
                        let url = href.split('#').next().unwrap_or_default();
                        reader.relative(url)?;
                        if let Some(target) =
                            wolai_url_id(url).and_then(|id| reader.wolai_targets?.get(id))
                        {
                            ("page_mention", json!({"page_id": target, "label": label}))
                        } else {
                            ("link", json!({"href": href}))
                        }
                    }
                    "bi" => {
                        let id = wolai_reference(data).unwrap_or_default();
                        let targets = reader.wolai_targets.ok_or(CoreError::NotFound)?;
                        let target = targets
                            .get(id)
                            .or_else(|| targets.get(self.owners.get(id)?));
                        let Some(target) = target else {
                            reader.warnings.push("未找到 wolai 内部引用的目标".into());
                            if node.text.is_empty() {
                                node.text = id.into();
                            }
                            continue;
                        };
                        if node.text.is_empty() {
                            node.text = id.into();
                        }
                        ("page_mention", json!({"page_id": target, "label": label}))
                    }
                    _ => continue,
                };
                node.marks.insert(mark.0.into(), mark.1);
            }
            if !node.text.is_empty() {
                nodes.push(node);
            }
        }
        Ok(nodes)
    }
}

fn wolai_reference(value: &Value) -> Option<&str> {
    value
        .as_str()
        .or_else(|| field(value, "id").as_str())
        .or_else(|| field(value, "block_id").as_str())
}

fn field<'a>(value: &'a Value, key: &str) -> &'a Value {
    value.get(key).unwrap_or(&Value::Null)
}

fn attribute<'a>(record: &'a Value, keys: &[&str]) -> &'a Value {
    let attrs = field(record, "attributes");
    keys.iter()
        .find_map(|key| {
            attrs
                .get(key)
                .or_else(|| record.get(key))
                .filter(|value| !value.is_null())
        })
        .unwrap_or(&Value::Null)
}

fn string(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn block_type(value: &Value) -> &str {
    string(field(value, "type"))
}

fn integer(value: &Value, default: u64) -> u64 {
    value
        .as_u64()
        .or_else(|| string(value).parse().ok())
        .unwrap_or(default)
}

fn flag(value: &Value) -> bool {
    value
        .as_bool()
        .unwrap_or(matches!(value.as_u64(), Some(1)) || string(value) == "true")
}

fn rich_plain(value: &Value) -> String {
    if let Some(value) = value.as_str() {
        return value.into();
    }
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| part.as_str().or_else(|| part.as_array()?.first()?.as_str()))
        .collect()
}

fn attr_text(record: &Value, keys: &[&str]) -> String {
    rich_plain(attribute(record, keys))
}

fn wolai_code(language: &str, source: &str) -> DocumentNode {
    let engine = language.to_ascii_lowercase();
    if matches!(engine.as_str(), "mermaid" | "plantuml") {
        DocumentNode::new("diagram", Vec::new())
            .with_attrs(json!({"engine": engine, "source": source}))
    } else {
        DocumentNode::new("code_block", vec![DocumentNode::text(source)])
            .with_attrs(json!({"language": language}))
    }
}

const WOLAI_COLORS: [(&str, [u8; 3]); 7] = [
    ("gray", [128, 128, 128]),
    ("red", [220, 55, 65]),
    ("orange", [220, 132, 40]),
    ("yellow", [230, 200, 55]),
    ("green", [57, 155, 90]),
    ("blue", [60, 125, 215]),
    ("purple", [145, 75, 185]),
];

fn semantic_color(value: &str) -> &'static str {
    let value = value.trim().to_ascii_lowercase();
    let named = value
        .trim_start_matches("color-")
        .trim_end_matches("_background")
        .trim_end_matches("-background");
    match named {
        "grey" | "black" | "brown" => return "gray",
        "pink" | "violet" | "magenta" => return "purple",
        "teal" | "cyan" => return "blue",
        _ => {}
    }
    if let Some((name, _)) = WOLAI_COLORS.iter().find(|(name, _)| *name == named) {
        return name;
    }
    let Some(rgb) = css_rgb(&value) else {
        return "default";
    };
    if rgb.iter().max() == rgb.iter().min() {
        return "gray";
    }
    WOLAI_COLORS
        .iter()
        .min_by_key(|(_, candidate)| {
            rgb.iter()
                .zip(candidate)
                .map(|(a, b)| (i32::from(*a) - i32::from(*b)).pow(2))
                .sum::<i32>()
        })
        .map_or("default", |(name, _)| name)
}

fn css_rgb(value: &str) -> Option<[u8; 3]> {
    if let Some(hex) = value.strip_prefix('#') {
        let rgb = u32::from_str_radix(hex, 16).ok()?;
        let (shift, scale) = match hex.len() {
            3 => (4, 17),
            6 => (8, 1),
            _ => return None,
        };
        let mask = (1 << shift) - 1;
        return Some([2, 1, 0].map(|channel| (((rgb >> (shift * channel)) & mask) * scale) as u8));
    }
    let mut channels = value
        .strip_prefix("rgb(")
        .or_else(|| value.strip_prefix("rgba("))?
        .strip_suffix(')')?
        .split(',');
    Some([
        channels.next()?.trim().parse().ok()?,
        channels.next()?.trim().parse().ok()?,
        channels.next()?.trim().parse().ok()?,
    ])
}

fn html_color(
    element: scraper::ElementRef<'_>,
    property: &str,
    attributes: &[&str],
) -> &'static str {
    let value = attributes
        .iter()
        .find_map(|attr| element.attr(attr))
        .or_else(|| {
            element.attr("style")?.split(';').find_map(|declaration| {
                let (name, value) = declaration.split_once(':')?;
                let name = name.trim();
                (name.eq_ignore_ascii_case(property)
                    || (property == "background-color" && name.eq_ignore_ascii_case("background")))
                .then_some(value)
            })
        });
    semantic_color(value.unwrap_or_default())
}

fn mark_html_text(nodes: &mut [DocumentNode], mark: &str, color: &str) {
    for node in nodes {
        if node.kind == "text" {
            node.marks
                .entry(mark.into())
                .or_insert_with(|| json!({"color": color}));
        }
        mark_html_text(&mut node.children, mark, color);
    }
}

fn html_toggle(element: scraper::ElementRef<'_>, children: Vec<DocumentNode>) -> DocumentNode {
    let summary = element.attr("data-summary").map(str::to_owned).or_else(|| {
        element
            .child_elements()
            .find(|child| {
                child.value().name() == "summary"
                    || child
                        .value()
                        .classes()
                        .any(|class| class == "wolai-toggle-summary")
            })
            .map(|child| child.text().collect::<String>())
    });
    let open = element.attr("open").is_some() || element.attr("data-open") == Some("true");
    DocumentNode::new("toggle", ensure_blocks(children))
        .with_attrs(json!({"summary": summary, "open": open}))
}

fn take_task_marker(nodes: &mut Vec<DocumentNode>) -> Option<bool> {
    if let Some(index) = nodes
        .iter()
        .position(|node| node.kind == "import_task_marker")
    {
        return Some(nodes.remove(index).flag("checked"));
    }
    nodes
        .iter_mut()
        .filter(|node| node.kind == "paragraph")
        .find_map(|node| take_task_marker(&mut node.children))
}
