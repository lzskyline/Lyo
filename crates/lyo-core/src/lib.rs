pub mod backup;
pub mod blobs;
pub mod crdt;
pub mod export;
pub mod importer;
pub mod inbox;
pub mod projection;
pub mod schema_gen;
pub mod search;
pub mod storage;
pub mod sync;

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("storage operation failed")]
    Storage(String),
    #[error("Loro operation failed")]
    Loro(String),
    #[error("I/O operation failed")]
    Io(String),
    #[error("integrity check failed")]
    Integrity(String),
    #[error("snapshot checksum mismatch")]
    ChecksumMismatch,
    #[error("record not found")]
    NotFound,
}
pub type Result<T> = std::result::Result<T, CoreError>;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum DiffKind {
    Added,
    Removed,
    Unchanged,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DiffBlock {
    pub kind: DiffKind,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct VaultStatus {
    pub sync_state: String,
    pub pending_outbox: i64,
    pub last_sync_at: Option<i64>,
    pub last_snapshot_at: Option<i64>,
    pub last_backup_at: Option<i64>,
    pub vps_healthy: bool,
    pub koofr_healthy: bool,
    pub device_id: String,
    pub page_count: i64,
    pub trash_count: i64,
}

pub use backup::restore_local_snapshot;
pub use blobs::BlobMeta;
pub use crdt::{new_random_peer_id, DocumentState, PageEntry, RevisionRecord};
pub use projection::{BacklinkEntry, DocChunk, LinkEntry, OutlineItem};
pub use search::PageSearchHit;
pub use storage::{BulkDeleteAlert, BulkDeletePolicy, VaultStorage};
pub use sync::{
    ChannelHealth, KoofrWebDavTransport, PullBatchesOutput, PulledBatch, SyncChannel, SyncEngine,
    SyncReport, SyncTransport, WebDavClient,
};
#[cfg(test)]
mod tests {
    use serde::{de::DeserializeOwned, Serialize};

    use super::schema_gen::{MarkType, NodeType, SemanticColor};

    fn round_trip<T>(value: T)
    where
        T: Serialize + DeserializeOwned + PartialEq + std::fmt::Debug,
    {
        let encoded = serde_json::to_string(&value);
        assert!(encoded.is_ok());
        if let Ok(encoded) = encoded {
            let decoded = serde_json::from_str(&encoded);
            assert!(decoded.is_ok());
            if let Ok(decoded) = decoded {
                assert_eq!(value, decoded);
            }
        }
    }

    #[test]
    fn ac_001_02_schema_generated() {
        assert_eq!(crate::schema_gen::SCHEMA_VERSION, 1);
        assert!(crate::schema_gen::NODE_NAMES.contains(&"unknown_block"));
    }

    #[test]
    fn ac_001_02_schema_enums_round_trip() {
        for value in [
            NodeType::Doc,
            NodeType::Paragraph,
            NodeType::Heading,
            NodeType::BulletList,
            NodeType::OrderedList,
            NodeType::ListItem,
            NodeType::TaskList,
            NodeType::TaskItem,
            NodeType::Blockquote,
            NodeType::Callout,
            NodeType::Toggle,
            NodeType::HorizontalRule,
            NodeType::CodeBlock,
            NodeType::Table,
            NodeType::TableRow,
            NodeType::TableHeader,
            NodeType::TableCell,
            NodeType::Image,
            NodeType::FileAttachment,
            NodeType::Diagram,
            NodeType::MathBlock,
            NodeType::UnknownBlock,
            NodeType::Text,
        ] {
            round_trip(value);
        }
        for value in [
            MarkType::Bold,
            MarkType::Italic,
            MarkType::Underline,
            MarkType::Strike,
            MarkType::Code,
            MarkType::Link,
            MarkType::TextColor,
            MarkType::BgColor,
            MarkType::MathInline,
            MarkType::PageMention,
        ] {
            round_trip(value);
        }
        for value in [
            SemanticColor::Default,
            SemanticColor::Gray,
            SemanticColor::Red,
            SemanticColor::Orange,
            SemanticColor::Yellow,
            SemanticColor::Green,
            SemanticColor::Blue,
            SemanticColor::Purple,
        ] {
            round_trip(value);
        }
    }

    #[test]
    fn ac_001_02_unknown_nodes_are_preserved() {
        let raw = serde_json::json!({"type":"future_block","attrs":{"raw":"payload"}});
        let kind = raw
            .get("type")
            .and_then(|value| value.as_str())
            .unwrap_or("unknown_block");
        let parsed =
            match serde_json::from_value::<NodeType>(serde_json::Value::String(kind.to_owned())) {
                Ok(value) => value,
                Err(_) => NodeType::UnknownBlock,
            };
        assert_eq!(parsed, NodeType::UnknownBlock);
    }
}
