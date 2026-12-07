use crate::blobs::{sanitize_attachment_name, BlobStore};
use crate::importer::ImportPage;
use crate::projection::DocumentNode;
use crate::storage::{now_ms, sha256_hex, VaultStorage};
use crate::{CoreError, Result};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::Path;
use ulid::Ulid;

pub const MAX_ATTACHMENT_BYTES: usize = 50 * 1024 * 1024;
const INBOX_TITLE: &str = "收集箱";

pub struct SharedAttachmentInput {
    pub name: String,
    pub mime: String,
    pub bytes: Vec<u8>,
}

pub struct SharedContentInput {
    pub title: Option<String>,
    pub text: Option<String>,
    pub url: Option<String>,
    pub attachments: Vec<SharedAttachmentInput>,
}

pub struct SharedCaptureResult {
    pub inbox_id: String,
    pub doc_id: String,
    pub title: String,
    pub imported_blobs: u32,
}

fn nonblank(value: Option<&str>) -> Option<&str> {
    value.filter(|text| !text.trim().is_empty())
}

fn paragraph(text: &str) -> DocumentNode {
    let children = if text.is_empty() {
        Vec::new()
    } else {
        vec![DocumentNode::text(text)]
    };
    DocumentNode::new("paragraph", children)
}

fn sql(error: rusqlite::Error) -> CoreError {
    CoreError::Storage(error.to_string())
}

impl VaultStorage {
    pub fn capture_shared_to_inbox(
        &self,
        blobs_root: &Path,
        input: &SharedContentInput,
    ) -> Result<SharedCaptureResult> {
        self.capture_shared_to_inbox_with_id(blobs_root, input, u128::from(Ulid::new()))
    }

    /// A persisted queue entry supplies the same identifier on every retry.
    pub fn capture_shared_to_inbox_with_id(
        &self,
        blobs_root: &Path,
        input: &SharedContentInput,
        capture_id: u128,
    ) -> Result<SharedCaptureResult> {
        let text = nonblank(input.text.as_deref());
        let url = nonblank(input.url.as_deref()).map(str::trim);
        if text.is_none() && url.is_none() && input.attachments.is_empty() {
            return Err(CoreError::InvalidInput("分享内容为空".into()));
        }
        for attachment in &input.attachments {
            if attachment.bytes.len() > MAX_ATTACHMENT_BYTES {
                return Err(CoreError::InvalidInput("附件不能超过 50 MiB".into()));
            }
            if attachment.mime.contains('\0') {
                return Err(CoreError::InvalidInput("附件类型无效".into()));
            }
        }
        let title = nonblank(input.title.as_deref())
            .map(str::trim)
            .or_else(|| text.and_then(|text| text.lines().find(|line| !line.trim().is_empty())))
            .or(url)
            .or_else(|| {
                input
                    .attachments
                    .first()
                    .map(|attachment| attachment.name.as_str())
            })
            .filter(|value| !value.trim().is_empty())
            .unwrap_or("速记")
            .chars()
            .take(120)
            .collect::<String>();

        let mut blocks = Vec::new();
        if let Some(text) = text {
            blocks.extend(
                text.split('\n')
                    .map(|line| paragraph(line.strip_suffix('\r').unwrap_or(line))),
            );
        }
        if let Some(url) = url {
            let mut label = DocumentNode::text(url);
            label
                .marks
                .insert("link".into(), json!({ "href": url, "title": null }));
            blocks.push(DocumentNode::new("paragraph", vec![label]));
        }
        let mut blobs = BTreeMap::new();
        for attachment in &input.attachments {
            let name = sanitize_attachment_name(&attachment.name);
            let mime = nonblank(Some(&attachment.mime))
                .map(str::trim)
                .unwrap_or("application/octet-stream");
            let hash = sha256_hex(&attachment.bytes);
            let block = if mime.to_ascii_lowercase().starts_with("image/") {
                DocumentNode::new("image", Vec::new()).with_attrs(
                    json!({ "src": format!("cas:{hash}"), "alt": name, "align": "center" }),
                )
            } else {
                DocumentNode::new("file_attachment", Vec::new())
                    .with_attrs(json!({ "id": hash, "name": name, "mime": mime, "size": attachment.bytes.len() }))
            };
            blocks.push(block);
            blobs
                .entry(hash)
                .or_insert((mime, attachment.bytes.as_slice()));
        }
        let imported_blobs = u32::try_from(blobs.len())
            .map_err(|_| CoreError::InvalidInput("附件数量超出范围".into()))?;
        let doc_id = Ulid::from(capture_id).to_string();
        let tx =
            Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate).map_err(sql)?;
        let existing = tx
            .query_row(
                "SELECT parent_id, title FROM page_index WHERE doc_id=?1",
                [&doc_id],
                |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(sql)?;
        if let Some((inbox_id, title)) = existing {
            return Ok(SharedCaptureResult {
                inbox_id: inbox_id.unwrap_or_default(),
                doc_id,
                title,
                imported_blobs,
            });
        }
        let existing_inbox: Option<String> = tx.query_row(
            "SELECT doc_id FROM page_index WHERE parent_id IS NULL AND deleted_at IS NULL AND title=?1 ORDER BY doc_id LIMIT 1",
            [INBOX_TITLE],
            |row| row.get(0),
        ).optional().map_err(sql)?;
        let mut pages = Vec::with_capacity(2);
        let inbox_id = existing_inbox.unwrap_or_else(|| {
            let id = Ulid::new().to_string();
            pages.push(ImportPage {
                id: id.clone(),
                parent: None,
                title: INBOX_TITLE.into(),
                existing: false,
                document: None,
            });
            id
        });
        pages.push(ImportPage {
            id: doc_id.clone(),
            parent: Some(inbox_id.clone()),
            title: title.clone(),
            existing: false,
            document: Some(DocumentNode::new("doc", blocks)),
        });
        self.persist_import(&tx, None, &pages, false)?;
        let store = BlobStore::new(blobs_root.to_path_buf());
        // Publish immutable file bytes before committing their references. A
        // failed commit can leave unreferenced bytes that are safe to reuse.
        for (hash, (mime, bytes)) in blobs {
            store.write(bytes, &hash)?;
            tx.execute(
                "INSERT INTO blobs(sha256,mime,size,present,created_at) VALUES(?1,?2,?3,1,?4)
                 ON CONFLICT(sha256) DO UPDATE SET present=1",
                params![hash, mime, bytes.len() as i64, now_ms()],
            )
            .map_err(sql)?;
        }
        tx.commit().map_err(sql)?;
        Ok(SharedCaptureResult {
            inbox_id,
            doc_id,
            title,
            imported_blobs,
        })
    }
}
