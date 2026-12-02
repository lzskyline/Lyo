use crate::blobs::BlobStore;
use crate::projection::DocumentNode;
use crate::storage::{map_io, VaultStorage};
use crate::{CoreError, Result};
use pulldown_cmark::{BlockQuoteKind, CodeBlockKind, Event, LinkType, Tag};
use rusqlite::{params, TransactionBehavior};
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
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
        let (mut files, selected) = read_input(source_path)?;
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
        self.persist_markdown_import(&tx, parent_id, &plan.pages)?;
        let blob_store = BlobStore::new(blobs_root.to_path_buf());
        for (hash, (path, mime)) in &blobs {
            let bytes = files.get(path).ok_or(CoreError::NotFound)?;
            blob_store.write(bytes, hash)?;
            tx.execute(
                "INSERT INTO blobs(sha256,mime,size,present,created_at) VALUES(?1,?2,?3,1,?4)
                 ON CONFLICT(sha256) DO UPDATE SET present=1",
                params![hash, mime, bytes.len() as i64, crate::storage::now_ms()],
            )
            .map_err(sql)?;
        }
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

fn read_input(path: &Path) -> Result<(Files, Option<PathBuf>)> {
    let mut files = Files::new();
    let mut total = 0;
    let metadata = fs::symlink_metadata(path).map_err(map_io)?;
    if metadata.is_dir() {
        read_directory(path, &mut files, &mut total)?;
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
    if !markdown_path(path) {
        return Err(invalid("import source must be Markdown, a folder, or ZIP"));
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

fn read_directory(root: &Path, files: &mut Files, total: &mut usize) -> Result<()> {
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
        let relative = resolve_relative(self.path, url)?;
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
        if let Some(path) = relative.filter(|path| !markdown_path(path)) {
            if let Some((hash, mime, size)) = self.asset(&path)? {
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
        if let Some(path) =
            resolve_relative(self.path, destination.split('#').next().unwrap_or_default())?
        {
            if let Some((hash, _, _)) = self.asset(&path)? {
                return Ok(DocumentNode::new("image", Vec::new())
                    .with_attrs(json!({"src": format!("cas:{hash}"), "alt": alt})));
            }
            self.warnings.push("未找到引用的本地图片".into());
        }
        let raw = json!({"src": destination, "alt": alt});
        Ok(DocumentNode::unknown("image", raw.to_string()))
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
    let mut path = root.to_path_buf();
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
    if !path.canonicalize().map_err(map_io)?.starts_with(root) {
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
                if !value.trim().is_empty() || !nodes.is_empty() {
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
        if matches!(name, "script" | "style" | "iframe" | "object" | "summary") {
            return Ok(Vec::new());
        }
        let children = self.html_children(element, depth)?;
        let node = match name {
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
                if let Some(background) = element.attr("data-background") {
                    cell.attrs.insert("background".into(), background.into());
                }
                cell
            }
            "p" | "div" => return Ok(textblock("paragraph", children, json!({}))),
            "h1" | "h2" | "h3" | "h4" => {
                return Ok(textblock(
                    "heading",
                    children,
                    json!({"level": name.trim_start_matches('h').parse::<u8>().unwrap_or(1)}),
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
                        .filter(|child| child.kind == "list_item")
                        .collect(),
                    (name == "ol").then(|| {
                        element
                            .attr("start")
                            .and_then(|value| value.parse().ok())
                            .unwrap_or(1)
                    }),
                ))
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
