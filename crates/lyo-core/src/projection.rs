//! Deterministic SQLite projections derived from Loro snapshots and updates.

use crate::storage::{extract_primary_text, sha256_hex, VaultStorage};
use crate::{CoreError, Result};
use loro::{ExportMode, LoroDoc, ToJson};
use rusqlite::params;
use std::collections::HashMap;

type ExistingChunk = (String, Option<Vec<u8>>);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkEntry {
    pub source_doc_id: String,
    pub target_doc_id: String,
    pub anchor: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BacklinkEntry {
    pub source_doc_id: String,
    pub source_title: String,
    pub anchor: String,
    pub context: String,
    pub snippet: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutlineItem {
    pub level: u8,
    pub title: String,
    pub anchor_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocChunk {
    pub chunk_id: String,
    pub doc_id: String,
    pub heading_path: String,
    pub ord: i64,
    pub text: String,
    pub hash: String,
    pub embedding: Option<Vec<u8>>,
}

impl VaultStorage {
    pub fn rebuild_projections(&mut self) -> Result<()> {
        let pages = self.all_page_entries_for_rebuild()?;
        let mut unique = HashMap::new();
        for page in pages {
            unique.insert(page.doc_id.clone(), page);
        }

        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        tx.execute("DELETE FROM page_index", [])
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        tx.execute("DELETE FROM links", [])
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        tx.execute("DELETE FROM doc_fts", [])
            .map_err(|error| CoreError::Storage(error.to_string()))?;

        for page in unique.values() {
            let snapshot: Vec<u8> = tx
                .query_row(
                    "SELECT snapshot FROM docs WHERE doc_id=?1",
                    params![page.doc_id],
                    |row| row.get(0),
                )
                .map_err(|error| CoreError::Storage(error.to_string()))?;
            let doc = LoroDoc::from_snapshot(&snapshot)
                .map_err(|error| CoreError::Loro(error.to_string()))?;
            let mut updates = tx
                .prepare("SELECT bytes FROM doc_updates WHERE doc_id=?1 ORDER BY id")
                .map_err(|error| CoreError::Storage(error.to_string()))?;
            let rows = updates
                .query_map(params![page.doc_id], |row| row.get::<_, Vec<u8>>(0))
                .map_err(|error| CoreError::Storage(error.to_string()))?;
            for row in rows {
                let bytes = row.map_err(|error| CoreError::Storage(error.to_string()))?;
                doc.import(&bytes)
                    .map_err(|error| CoreError::Loro(error.to_string()))?;
            }
            let plain_text = extract_primary_text(&doc);
            let content_hash = sha256_hex(plain_text.as_bytes());
            tx.execute(
                "INSERT INTO page_index(doc_id,node_id,parent_id,title,icon,pinned,deleted_at,edited_after_delete,plain_text,content_hash,opened_at,updated_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
                params![
                    page.doc_id,
                    page.node_id,
                    page.parent_id,
                    page.title,
                    page.icon,
                    if page.pinned { 1_i64 } else { 0_i64 },
                    page.deleted_at,
                    if page.edited_after_delete { 1_i64 } else { 0_i64 },
                    plain_text,
                    content_hash,
                    page.opened_at,
                    page.updated_at
                ],
            )
            .map_err(|error| CoreError::Storage(error.to_string()))?;
            tx.execute("DELETE FROM doc_fts WHERE doc_id=?1", params![page.doc_id])
                .map_err(|error| CoreError::Storage(error.to_string()))?;
            tx.execute(
                "INSERT INTO doc_fts(doc_id,title,plain_text,content_hash) VALUES(?1,?2,?3,?4)",
                params![page.doc_id, page.title, plain_text, content_hash],
            )
            .map_err(|error| CoreError::Storage(error.to_string()))?;
            for (destination, anchor) in crate::storage::extract_links_from_doc(&doc, &plain_text) {
                tx.execute(
                    "INSERT OR IGNORE INTO links(src,dst,anchor) VALUES(?1,?2,?3)",
                    params![page.doc_id, destination, anchor],
                )
                .map_err(|error| CoreError::Storage(error.to_string()))?;
            }
            insert_chunks_tx(&tx, &page.doc_id, &plain_text)?;
        }
        tx.execute(
            "DELETE FROM chunks WHERE doc_id NOT IN (SELECT doc_id FROM page_index)",
            [],
        )
        .map_err(|error| CoreError::Storage(error.to_string()))?;
        tx.commit()
            .map_err(|error| CoreError::Storage(error.to_string()))
    }

    pub fn projected_content_hash(&self, doc_id: &str) -> Result<String> {
        self.conn
            .query_row(
                "SELECT content_hash FROM page_index WHERE doc_id=?1",
                params![doc_id],
                |row| row.get(0),
            )
            .map_err(|error| match error {
                rusqlite::Error::QueryReturnedNoRows => CoreError::NotFound,
                other => CoreError::Storage(other.to_string()),
            })
    }

    pub fn export_document_snapshot(&self, doc_id: &str) -> Result<Vec<u8>> {
        self.load_loro(doc_id).and_then(|doc| {
            doc.export(ExportMode::Snapshot)
                .map_err(|error| CoreError::Loro(error.to_string()))
        })
    }

    pub fn list_outgoing_links(&self, source_doc_id: &str) -> Result<Vec<LinkEntry>> {
        let mut statement = self
            .conn
            .prepare("SELECT src,dst,anchor FROM links WHERE src=?1 ORDER BY rowid")
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let rows = statement
            .query_map(params![source_doc_id], |row| {
                Ok(LinkEntry {
                    source_doc_id: row.get(0)?,
                    target_doc_id: row.get(1)?,
                    anchor: row.get(2)?,
                })
            })
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let mut links = Vec::new();
        for row in rows {
            links.push(row.map_err(|error| CoreError::Storage(error.to_string()))?);
        }
        Ok(links)
    }

    pub fn list_backlinks(&self, target_doc_id: &str) -> Result<Vec<BacklinkEntry>> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT l.src,p.title,l.anchor,p.plain_text
                 FROM links l JOIN page_index p ON p.doc_id=l.src
                 WHERE l.dst=?1 AND p.deleted_at IS NULL ORDER BY l.src,l.anchor",
            )
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let rows = statement
            .query_map(params![target_doc_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let mut result = Vec::new();
        for row in rows {
            let (source_doc_id, source_title, anchor, text) =
                row.map_err(|error| CoreError::Storage(error.to_string()))?;
            let context = backlink_context(&text, target_doc_id);
            result.push(BacklinkEntry {
                source_doc_id,
                source_title,
                anchor,
                context: context.clone(),
                snippet: context,
            });
        }
        Ok(result)
    }

    pub fn extract_outline(&self, doc_id: &str) -> Result<Vec<OutlineItem>> {
        let doc = self.load_loro(doc_id)?;
        if let Some(root) = doc.try_get_map("doc") {
            let value = root.get_deep_value().to_json_value();
            if value.get("children").is_some() {
                return Ok(parse_structured_outline(&value));
            }
        }
        let text = self
            .conn
            .query_row(
                "SELECT plain_text FROM page_index WHERE doc_id=?1",
                params![doc_id],
                |row| row.get::<_, String>(0),
            )
            .map_err(|error| match error {
                rusqlite::Error::QueryReturnedNoRows => CoreError::NotFound,
                other => CoreError::Storage(other.to_string()),
            })?;
        let outline = parse_outline(&text);
        if !outline.is_empty() {
            return Ok(outline);
        }
        Ok(parse_structured_outline(
            &doc.get_deep_value().to_json_value(),
        ))
    }

    pub fn list_doc_chunks(&self, doc_id: &str) -> Result<Vec<DocChunk>> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT chunk_id,doc_id,heading_path,ord,text,hash,embedding
                 FROM chunks WHERE doc_id=?1 ORDER BY ord,chunk_id",
            )
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let rows = statement
            .query_map(params![doc_id], |row| {
                Ok(DocChunk {
                    chunk_id: row.get(0)?,
                    doc_id: row.get(1)?,
                    heading_path: row.get(2)?,
                    ord: row.get(3)?,
                    text: row.get(4)?,
                    hash: row.get(5)?,
                    embedding: row.get(6)?,
                })
            })
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let mut chunks = Vec::new();
        for row in rows {
            chunks.push(row.map_err(|error| CoreError::Storage(error.to_string()))?);
        }
        Ok(chunks)
    }
}

pub(crate) fn insert_chunks_tx(
    tx: &rusqlite::Transaction<'_>,
    doc_id: &str,
    text: &str,
) -> Result<()> {
    let mut existing: HashMap<String, Vec<ExistingChunk>> = HashMap::new();
    {
        let mut statement = tx
            .prepare("SELECT hash,chunk_id,embedding FROM chunks WHERE doc_id=?1")
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let rows = statement
            .query_map(params![doc_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<Vec<u8>>>(2)?,
                ))
            })
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        for row in rows {
            let (hash, chunk_id, embedding) =
                row.map_err(|error| CoreError::Storage(error.to_string()))?;
            existing
                .entry(hash)
                .or_default()
                .push((chunk_id, embedding));
        }
    }
    tx.execute("DELETE FROM chunks WHERE doc_id=?1", params![doc_id])
        .map_err(|error| CoreError::Storage(error.to_string()))?;
    for (ord, (heading_path, chunk_text)) in parse_chunks(text).into_iter().enumerate() {
        let ord = i64::try_from(ord)
            .map_err(|_| CoreError::InvalidInput("too many document chunks".to_owned()))?;
        let hash_input = format!("{heading_path}\n{chunk_text}");
        let hash = sha256_hex(hash_input.as_bytes());
        let (chunk_id, embedding) = existing
            .get_mut(&hash)
            .and_then(Vec::pop)
            .unwrap_or_else(|| (sha256_hex(format!("{doc_id}\n{hash}").as_bytes()), None));
        tx.execute(
            "INSERT INTO chunks(chunk_id,doc_id,heading_path,ord,text,hash,embedding)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                chunk_id,
                doc_id,
                heading_path,
                ord,
                chunk_text,
                hash,
                embedding
            ],
        )
        .map_err(|error| CoreError::Storage(error.to_string()))?;
    }
    Ok(())
}

fn parse_chunks(text: &str) -> Vec<(String, String)> {
    let mut chunks = Vec::new();
    let mut path: Vec<String> = Vec::new();
    let mut body = Vec::new();
    let flush = |chunks: &mut Vec<(String, String)>, path: &[String], body: &mut Vec<String>| {
        let value = body.join("\n").trim().to_owned();
        if !value.is_empty() {
            chunks.push((path.join(" > "), value));
        }
        body.clear();
    };
    for line in text.lines() {
        let heading = line.trim_start();
        let level = heading
            .chars()
            .take_while(|character| *character == '#')
            .count();
        let is_heading = (1..=4).contains(&level) && heading.chars().nth(level) == Some(' ');
        if is_heading {
            flush(&mut chunks, &path, &mut body);
            let title = heading
                .get(level + 1..)
                .unwrap_or_default()
                .trim()
                .to_owned();
            path.truncate(level.saturating_sub(1));
            path.push(title);
        } else {
            body.push(line.to_owned());
        }
    }
    flush(&mut chunks, &path, &mut body);
    chunks
}

fn parse_structured_outline(value: &serde_json::Value) -> Vec<OutlineItem> {
    let mut result = Vec::new();
    collect_structured_outline(value, &mut result);
    result
}

fn collect_structured_outline(value: &serde_json::Value, result: &mut Vec<OutlineItem>) {
    match value {
        serde_json::Value::Array(values) => {
            for child in values {
                collect_structured_outline(child, result);
            }
        }
        serde_json::Value::Object(values) => {
            if values
                .get("nodeName")
                .or_else(|| values.get("type"))
                .and_then(serde_json::Value::as_str)
                == Some("heading")
            {
                let attrs = values
                    .get("attributes")
                    .or_else(|| values.get("attrs"))
                    .and_then(serde_json::Value::as_object);
                let level = attrs
                    .and_then(|map| map.get("level"))
                    .and_then(serde_json::Value::as_u64)
                    .and_then(|raw| u8::try_from(raw).ok())
                    .filter(|value| (1..=4).contains(value));
                if let Some(level) = level {
                    let mut title = String::new();
                    collect_loro_text(value, &mut title);
                    if !title.is_empty() {
                        let digest: String =
                            sha256_hex(title.as_bytes()).chars().take(12).collect();
                        result.push(OutlineItem {
                            level,
                            title,
                            anchor_id: format!("heading-{digest}"),
                        });
                    }
                }
            }
            for child in values.values() {
                collect_structured_outline(child, result);
            }
        }
        _ => {}
    }
}

fn parse_outline(text: &str) -> Vec<OutlineItem> {
    let mut result = Vec::new();
    for line in text.lines() {
        let value = line.trim_start();
        let level = value
            .chars()
            .take_while(|character| *character == '#')
            .count();
        if !(1..=4).contains(&level) || value.chars().nth(level) != Some(' ') {
            continue;
        }
        let title = value.get(level + 1..).unwrap_or_default().trim().to_owned();
        let digest: String = sha256_hex(title.as_bytes()).chars().take(12).collect();
        let anchor_id = format!("heading-{digest}");
        result.push(OutlineItem {
            level: u8::try_from(level).unwrap_or(4),
            title,
            anchor_id,
        });
    }
    result
}

fn backlink_context(text: &str, target: &str) -> String {
    let needle = format!("[[{target}");
    let position = text.find(&needle).unwrap_or(0);
    let requested_start = position.saturating_sub(60);
    let start = text
        .char_indices()
        .rev()
        .find_map(|(index, _)| (index <= requested_start).then_some(index))
        .unwrap_or(0);
    let requested_end = position
        .saturating_add(needle.len())
        .saturating_add(60)
        .min(text.len());
    let end = text
        .char_indices()
        .find_map(|(index, _)| (index >= requested_end).then_some(index))
        .unwrap_or(text.len());
    let prefix = if start > 0 { "…" } else { "" };
    let suffix = if end < text.len() { "…" } else { "" };
    format!(
        "{prefix}{}{suffix}",
        text.get(start..end).unwrap_or_default()
    )
}

pub(crate) fn document_blocks(doc: &LoroDoc) -> Vec<String> {
    editor_blocks(doc).unwrap_or_else(|| {
        extract_primary_text(doc)
            .lines()
            .map(String::from)
            .collect()
    })
}

pub(crate) fn editor_blocks(doc: &LoroDoc) -> Option<Vec<String>> {
    let root = doc.try_get_map("doc")?.get_deep_value().to_json_value();
    let blocks = root.get("children")?.as_array()?;
    Some(
        blocks
            .iter()
            .map(|block| {
                let mut text = String::new();
                collect_loro_text(block, &mut text);
                text
            })
            .collect(),
    )
}

fn collect_loro_text(value: &serde_json::Value, text: &mut String) {
    if let Some(value) = value.as_str() {
        text.push_str(value);
    }
    if let Some(children) = value.as_array() {
        for child in children {
            collect_loro_text(child, text);
        }
    }
    if value.get("nodeName").and_then(serde_json::Value::as_str) == Some("image") {
        if let Some(caption) = value
            .get("attributes")
            .and_then(|attributes| attributes.get("caption"))
            .and_then(serde_json::Value::as_str)
        {
            text.push_str(caption);
        }
    }
    for key in ["meta", "text", "children", "content"] {
        if let Some(child) = value.get(key) {
            collect_loro_text(child, text);
        }
    }
}

/// A lossless editor node. Attribute names and mark names follow the editor schema.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct DocumentNode {
    pub kind: String,
    pub attrs: serde_json::Map<String, serde_json::Value>,
    pub children: Vec<Self>,
    pub text: String,
    pub marks: std::collections::BTreeMap<String, serde_json::Value>,
}

impl DocumentNode {
    pub(crate) fn new(kind: &str, children: Vec<Self>) -> Self {
        Self {
            kind: kind.into(),
            attrs: Default::default(),
            children,
            text: String::new(),
            marks: Default::default(),
        }
    }

    pub(crate) fn with_attrs(mut self, attrs: serde_json::Value) -> Self {
        if let serde_json::Value::Object(attrs) = attrs {
            self.attrs = attrs;
        }
        self
    }

    pub(crate) fn text(text: impl Into<String>) -> Self {
        let mut node = Self::new("text", Vec::new());
        node.text = text.into();
        node
    }

    pub(crate) fn attr(&self, key: &str) -> &str {
        self.attrs
            .get(key)
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
    }

    pub(crate) fn number(&self, key: &str, default: u64) -> u64 {
        self.attrs
            .get(key)
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(default)
    }

    pub(crate) fn flag(&self, key: &str) -> bool {
        self.attrs
            .get(key)
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false)
    }

    pub(crate) fn text_content(&self) -> String {
        if self.kind == "hard_break" {
            return String::from("\n");
        }
        if self.kind == "text" {
            return self.text.clone();
        }
        self.children.iter().map(Self::text_content).collect()
    }

    pub(crate) fn unknown(original_type: &str, raw: impl Into<String>) -> Self {
        Self::new("unknown_block", Vec::new()).with_attrs(serde_json::json!({
            "original_type": original_type, "raw": raw.into(),
        }))
    }
}

pub fn extract_document_ast(doc: &LoroDoc) -> DocumentNode {
    if let Some(root) = doc.try_get_map("doc") {
        let node = read_editor_node(&root);
        if node.kind == "doc" {
            return node;
        }
    }
    let text = ["content", "text"]
        .into_iter()
        .find_map(|key| {
            doc.try_get_text(key)
                .map(|text| text.to_string())
                .filter(|text| !text.is_empty())
        })
        .unwrap_or_default();
    DocumentNode::new(
        "doc",
        vec![DocumentNode::new(
            "paragraph",
            vec![DocumentNode::text(text)],
        )],
    )
}

fn read_editor_node(map: &loro::LoroMap) -> DocumentNode {
    use loro::{Container, ValueOrContainer};
    let kind = map
        .get("nodeName")
        .map(|value| value.get_deep_value().to_json_value())
        .and_then(|value| value.as_str().map(String::from))
        .unwrap_or_default();
    let mut node = DocumentNode::new(&kind, Vec::new());
    if let Some(attrs) = map.get("attributes") {
        node = node.with_attrs(attrs.get_deep_value().to_json_value());
    }
    if let Some(ValueOrContainer::Container(Container::List(list))) = map.get("children") {
        list.for_each(|child| match child {
            ValueOrContainer::Container(Container::Map(child)) => {
                node.children.push(read_editor_node(&child))
            }
            ValueOrContainer::Container(Container::Text(text)) => {
                for delta in text.to_delta() {
                    if let loro::TextDelta::Insert { insert, attributes } = delta {
                        let mut text = DocumentNode::text(insert);
                        text.marks
                            .extend(attributes.into_iter().flatten().filter_map(|(key, value)| {
                                let value = value.to_json_value();
                                (!value.is_null()).then_some((key, value))
                            }));
                        node.children.push(text);
                    }
                }
            }
            value => node.children.push(DocumentNode::unknown(
                "loro_value",
                value.get_deep_value().to_json_value().to_string(),
            )),
        });
    }
    if crate::schema_gen::NODE_NAMES.contains(&kind.as_str()) || kind == "hard_break" {
        node
    } else {
        let raw = serde_json::json!({
            "loro": map.get_deep_value().to_json_value(),
            "structure": node,
        });
        DocumentNode::unknown(&kind, raw.to_string())
    }
}

pub fn build_document_ast(root: &DocumentNode) -> Result<LoroDoc> {
    let doc = LoroDoc::new();
    replace_document_ast(&doc, root)?;
    Ok(doc)
}

pub(crate) fn replace_document_ast(doc: &LoroDoc, root: &DocumentNode) -> Result<()> {
    if root.kind != "doc" {
        return Err(CoreError::InvalidInput(String::from(
            "expected document root",
        )));
    }
    let mut styles = loro::StyleConfigMap::new();
    for &name in crate::schema_gen::MARK_NAMES {
        let config = if matches!(name, "link" | "page_mention") {
            loro::StyleConfig::new()
        } else {
            loro::StyleConfig::new().expand(loro::ExpandType::After)
        };
        styles.insert(name.into(), config);
    }
    doc.config_text_style(styles);
    write_editor_node(&doc.get_map("doc"), root)?;
    doc.commit();
    Ok(())
}

fn write_editor_node(map: &loro::LoroMap, node: &DocumentNode) -> Result<()> {
    use loro::{Container, LoroList, LoroMap, LoroText, LoroValue, TextDelta, ValueOrContainer};
    let loro_error = |error: loro::LoroError| CoreError::Loro(error.to_string());
    map.insert("nodeName", node.kind.as_str())
        .map_err(loro_error)?;
    let attrs = match map.get("attributes") {
        Some(ValueOrContainer::Container(Container::Map(attrs))) => attrs,
        _ => map
            .insert_container("attributes", LoroMap::new())
            .map_err(loro_error)?,
    };
    for key in attrs.keys() {
        if !node.attrs.contains_key(key.as_str()) {
            attrs.delete(key.as_str()).map_err(loro_error)?;
        }
    }
    for (key, value) in &node.attrs {
        attrs
            .insert(key, LoroValue::from(value.clone()))
            .map_err(loro_error)?;
    }
    let list = match map.get("children") {
        Some(ValueOrContainer::Container(Container::List(list))) => list,
        _ => map
            .insert_container("children", LoroList::new())
            .map_err(loro_error)?,
    };
    if !list.is_empty() {
        list.delete(0, list.len()).map_err(loro_error)?;
    }
    let mut children = node.children.iter().peekable();
    while let Some(child) = children.next() {
        if child.kind == "text" {
            let text = list.push_container(LoroText::new()).map_err(loro_error)?;
            let delta = std::iter::once(child)
                .chain(std::iter::from_fn(|| {
                    children.next_if(|next| next.kind == "text")
                }))
                .filter(|child| !child.text.is_empty())
                .map(|child| TextDelta::Insert {
                    insert: child.text.clone(),
                    attributes: Some(
                        child
                            .marks
                            .iter()
                            .filter(|(name, _)| {
                                crate::schema_gen::MARK_NAMES.contains(&name.as_str())
                            })
                            .map(|(name, value)| (name.clone(), LoroValue::from(value.clone())))
                            .collect(),
                    ),
                })
                .collect::<Vec<_>>();
            text.apply_delta(&delta).map_err(loro_error)?;
        } else {
            let child_map = list.push_container(LoroMap::new()).map_err(loro_error)?;
            write_editor_node(&child_map, child)?;
        }
    }
    if node.kind == "doc" && list.is_empty() {
        let paragraph = list.push_container(LoroMap::new()).map_err(loro_error)?;
        write_editor_node(&paragraph, &DocumentNode::new("paragraph", Vec::new()))?;
    }
    Ok(())
}
