use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u32 = 1;

pub const fn default_schema_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncBatch {
    pub batch_id: String,
    pub device_id: String,
    pub entries: Vec<SyncEntry>,
    pub blob_refs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SyncEntry {
    pub doc_id: String,
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(with = "base64_bytes")]
    pub update_bytes: Vec<u8>,
}

mod base64_bytes {
    use super::{Engine, STANDARD};
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(&STANDARD.encode(bytes))
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Vec<u8>, D::Error>
    where
        D: Deserializer<'de>,
    {
        let encoded = String::deserialize(deserializer)?;
        STANDARD.decode(encoded).map_err(serde::de::Error::custom)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Handshake {
    pub protocol_version: u32,
    pub client_version: String,
    pub device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HandshakeAck {
    pub protocol_version: u32,
    pub min_client_version: String,
    pub latest_seq: i64,
    pub server_time_ms: i64,
    pub read_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PairRequest {
    pub pairing_code: String,
    pub device_name: String,
    pub client_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PairResponse {
    pub workspace_id: String,
    pub device_id: String,
    pub token: String,
    pub min_client_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PushRequest {
    pub batch: SyncBatch,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PushResponse {
    pub seq: i64,
    pub batch_id: String,
    pub deduplicated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PullResponse {
    pub events: Vec<SequencedBatch>,
    pub latest_seq: i64,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SequencedBatch {
    pub seq: i64,
    pub created_at: i64,
    pub batch: SyncBatch,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", content = "data")]
pub enum WsClientMessage {
    Handshake(Handshake),
    Push(PushRequest),
    Pull { after_seq: i64, limit: u32 },
    Ping,
    Ack { seq: i64 },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", content = "data")]
pub enum WsServerMessage {
    HandshakeAck(HandshakeAck),
    PushAck(PushResponse),
    Batch(SequencedBatch),
    PullResult(PullResponse),
    Pong,
    Error { code: String, message: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HealthStatus {
    pub ok: bool,
    pub workspace_id: Option<String>,
    pub latest_seq: i64,
    pub device_count: i64,
    pub min_client_version: String,
    pub db_integrity: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateManifest {
    pub version: String,
    pub url: String,
    pub sha256: String,
    pub signature: Option<String>,
    pub published_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Version(u64, u64, u64);

fn parse_version(version: &str) -> Option<Version> {
    let mut parts = version.split('.');
    let major_text = parts.next()?;
    let minor_text = parts.next()?;
    let patch_text = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if [major_text, minor_text, patch_text].iter().any(|part| {
        part.is_empty()
            || part.len() > 1 && part.starts_with('0')
            || !part.bytes().all(|byte| byte.is_ascii_digit())
    }) {
        return None;
    }
    let major = major_text.parse::<u64>().ok()?;
    let minor = minor_text.parse::<u64>().ok()?;
    let patch = patch_text.parse::<u64>().ok()?;
    Some(Version(major, minor, patch))
}

pub fn is_client_version_allowed(client_version: &str, min_client_version: &str) -> bool {
    match (
        parse_version(client_version),
        parse_version(min_client_version),
    ) {
        (Some(client), Some(minimum)) => client >= minimum,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_round_trip_and_binary_encoding() {
        let value = WsClientMessage::Push(PushRequest {
            batch: SyncBatch {
                batch_id: String::from("b"),
                device_id: String::from("d"),
                entries: vec![SyncEntry {
                    doc_id: String::from("doc"),
                    schema_version: 1,
                    update_bytes: vec![0, 1, 255],
                }],
                blob_refs: Vec::new(),
            },
        });
        let encoded = serde_json::to_vec(&value);
        assert!(encoded.is_ok());
        let encoded = encoded.unwrap_or_default();
        let decoded = serde_json::from_slice::<WsClientMessage>(&encoded);
        assert!(decoded.is_ok());
        if let Ok(decoded) = decoded {
            assert_eq!(value, decoded);
        }
        let text = String::from_utf8(encoded);
        assert!(text.is_ok());
        if let Ok(text) = text {
            assert!(text.contains("AAH/"));
        }
    }

    #[test]
    fn semver_is_strict_and_numeric() {
        assert!(is_client_version_allowed("1.10.0", "1.9.9"));
        assert!(!is_client_version_allowed("1.2", "1.0.0"));
        assert!(!is_client_version_allowed("1.0.0-beta", "1.0.0"));
        assert!(!is_client_version_allowed("01.0.0", "1.0.0"));
        assert!(!is_client_version_allowed("1.0.0", "bad"));
    }

    #[test]
    fn sync_entry_defaults_schema_version_for_legacy_payloads() {
        let payload = r#"{"doc_id":"doc","update_bytes":"AA=="}"#;
        let entry = serde_json::from_str::<SyncEntry>(payload);
        assert!(entry.is_ok());
        if let Ok(entry) = entry {
            assert_eq!(entry.schema_version, 1);
            assert_eq!(entry.update_bytes, vec![0]);
        }
    }
}
