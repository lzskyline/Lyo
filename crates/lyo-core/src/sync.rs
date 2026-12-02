//! Runtime-independent dual-channel synchronisation.

use crate::blobs::BlobStore;
use crate::storage::{map_io, sha256_hex};
use crate::{BulkDeletePolicy, CoreError, Result, VaultStorage};
use lyo_sync_proto::SyncBatch;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SyncChannel {
    Vps,
    Koofr,
}

impl SyncChannel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Vps => "vps",
            Self::Koofr => "koofr",
        }
    }

    pub fn parse(value: &str) -> Result<Self> {
        match value {
            "vps" => Ok(Self::Vps),
            "koofr" => Ok(Self::Koofr),
            _ => Err(CoreError::InvalidInput(String::from(
                "invalid sync channel",
            ))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChannelHealth {
    pub healthy: bool,
    pub read_only: bool,
    pub min_client_version: Option<String>,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PulledBatch {
    pub peer: String,
    pub cursor: String,
    pub batch: SyncBatch,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullBatchesOutput {
    pub batches: Vec<PulledBatch>,
    pub next_cursors: BTreeMap<String, String>,
    pub read_only: bool,
    pub min_client_version: Option<String>,
}

pub trait SyncTransport {
    fn channel(&self) -> SyncChannel;
    fn health(&mut self) -> Result<ChannelHealth>;
    fn put_blob(&mut self, sha256: &str, bytes: &[u8]) -> Result<()>;
    fn get_blob(&mut self, sha256: &str) -> Result<Vec<u8>>;
    fn push_batch(&mut self, batch: &SyncBatch) -> Result<String>;
    fn pull_batches(&mut self, cursors: &BTreeMap<String, String>) -> Result<PullBatchesOutput>;

    fn publish_cursors(&mut self, _cursors: &BTreeMap<String, String>) -> Result<()> {
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncReport {
    pub vps: Option<ChannelHealth>,
    pub koofr: Option<ChannelHealth>,
    pub pushed: usize,
    pub pulled: usize,
    pub read_only: bool,
}

#[derive(Debug, Clone)]
pub struct SyncEngine {
    max_supported_schema_version: u32,
    bulk_delete_policy: BulkDeletePolicy,
}

impl Default for SyncEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl SyncEngine {
    pub fn new() -> Self {
        Self {
            max_supported_schema_version: crate::schema_gen::SCHEMA_VERSION,
            bulk_delete_policy: BulkDeletePolicy::default(),
        }
    }

    pub fn with_max_supported_schema_version(max_supported_schema_version: u32) -> Self {
        Self {
            max_supported_schema_version,
            bulk_delete_policy: BulkDeletePolicy::default(),
        }
    }

    pub fn with_bulk_delete_policy(mut self, policy: BulkDeletePolicy) -> Self {
        self.bulk_delete_policy = policy;
        self
    }

    pub const fn max_supported_schema_version(&self) -> u32 {
        self.max_supported_schema_version
    }

    pub fn sync_once<V, K>(
        &self,
        storage: &VaultStorage,
        blobs_root: &Path,
        vps: Option<&mut V>,
        koofr: Option<&mut K>,
        now: i64,
    ) -> Result<SyncReport>
    where
        V: SyncTransport,
        K: SyncTransport,
    {
        storage.set_sync_meta(
            "max_supported_schema_version",
            &self.max_supported_schema_version.to_string(),
        )?;
        let mut report = SyncReport {
            vps: None,
            koofr: None,
            pushed: 0,
            pulled: 0,
            read_only: false,
        };
        if let Some(transport) = vps {
            match self.sync_channel(storage, blobs_root, transport, now) {
                Ok((health, pushed, pulled, read_only)) => {
                    report.vps = Some(health);
                    report.pushed = report.pushed.saturating_add(pushed);
                    report.pulled = report.pulled.saturating_add(pulled);
                    report.read_only |= read_only;
                }
                Err(error) => {
                    report.vps = Some(ChannelHealth {
                        healthy: false,
                        read_only: false,
                        min_client_version: None,
                        detail: sanitise_error(&error),
                    });
                    storage.set_sync_meta("vps_healthy", "0")?;
                }
            }
        }
        if let Some(transport) = koofr {
            match self.sync_channel(storage, blobs_root, transport, now) {
                Ok((health, pushed, pulled, read_only)) => {
                    report.koofr = Some(health);
                    report.pushed = report.pushed.saturating_add(pushed);
                    report.pulled = report.pulled.saturating_add(pulled);
                    report.read_only |= read_only;
                }
                Err(error) => {
                    report.koofr = Some(ChannelHealth {
                        healthy: false,
                        read_only: false,
                        min_client_version: None,
                        detail: sanitise_error(&error),
                    });
                    storage.set_sync_meta("koofr_healthy", "0")?;
                }
            }
        }
        if report
            .vps
            .iter()
            .chain(&report.koofr)
            .any(|health| health.healthy)
        {
            storage.set_sync_meta("last_sync_at", &now.to_string())?;
        }
        storage.set_sync_meta("sync_read_only", if report.read_only { "1" } else { "0" })?;
        Ok(report)
    }

    fn sync_channel<T: SyncTransport>(
        &self,
        storage: &VaultStorage,
        blobs_root: &Path,
        transport: &mut T,
        now: i64,
    ) -> Result<(ChannelHealth, usize, usize, bool)> {
        let channel = transport.channel();
        let health = transport.health()?;
        storage.set_sync_meta(
            &format!("{}_healthy", channel.as_str()),
            if health.healthy { "1" } else { "0" },
        )?;
        if !health.healthy {
            return Err(CoreError::Io(String::from("sync channel unavailable")));
        }
        let mut pushed = 0_usize;
        if !health.read_only {
            for batch_id in storage.pending_outbox(channel)? {
                let batch = storage.sync_batch(&batch_id)?;
                for sha256 in &batch.blob_refs {
                    if !storage.blob_uploaded(sha256, channel.as_str())? {
                        let bytes = storage.get_blob(blobs_root, sha256)?;
                        transport.put_blob(sha256, &bytes)?;
                        storage.mark_blob_uploaded(sha256, channel.as_str())?;
                    }
                }
                let ack_ref = transport.push_batch(&batch)?;
                storage.ack_outbox(&batch_id, channel, &ack_ref, now)?;
                pushed = pushed.saturating_add(1);
            }
        }
        let cursors = storage.sync_cursors(channel)?;
        let pulled_output = transport.pull_batches(&cursors)?;
        let mut pulled = 0_usize;
        let mut next = pulled_output.next_cursors;
        let blobs = BlobStore::new(blobs_root.into());
        for pulled_batch in &pulled_output.batches {
            for sha256 in &pulled_batch.batch.blob_refs {
                let path = blobs.path_for(sha256)?;
                if path.is_file() {
                    storage.get_blob(blobs_root, sha256)?;
                } else {
                    let bytes = transport.get_blob(sha256)?;
                    if sha256_hex(&bytes) != *sha256 {
                        return Err(CoreError::ChecksumMismatch);
                    }
                    storage.put_blob(blobs_root, &bytes, "application/octet-stream", None, None)?;
                }
            }
            if storage.apply_remote_batch(
                &pulled_batch.batch,
                channel,
                now,
                &self.bulk_delete_policy,
            )? {
                pulled = pulled.saturating_add(1);
            }
            let cursor = next
                .entry(pulled_batch.peer.clone())
                .or_insert_with(|| pulled_batch.cursor.clone());
            if let (Ok(old), Ok(new)) = (cursor.parse::<u64>(), pulled_batch.cursor.parse::<u64>())
            {
                if old < new {
                    cursor.clone_from(&pulled_batch.cursor);
                }
            }
        }
        for (peer, cursor) in next {
            storage.advance_sync_cursor(channel, &peer, &cursor)?;
        }
        if channel == SyncChannel::Koofr {
            transport.publish_cursors(&storage.sync_cursors(channel)?)?;
        }
        let read_only = health.read_only || pulled_output.read_only;
        Ok((health, pushed, pulled, read_only))
    }
}

fn sanitise_error(error: &CoreError) -> String {
    match error {
        CoreError::ChecksumMismatch => String::from("checksum mismatch"),
        CoreError::Integrity(_) => String::from("integrity check failed"),
        CoreError::Io(_) => String::from("I/O operation failed"),
        CoreError::Storage(_) => String::from("storage operation failed"),
        CoreError::Loro(_) => String::from("document operation failed"),
        CoreError::InvalidInput(_) => String::from("invalid sync input"),
        CoreError::NotFound => String::from("record not found"),
    }
}

pub trait WebDavClient {
    /// Returns depth-one names. Directory names may end in a slash.
    fn list_dir(&mut self, dir: &str) -> Result<Vec<String>>;
    fn get_bytes(&mut self, path: &str) -> Result<Vec<u8>>;
    fn put_bytes(&mut self, path: &str, bytes: &[u8]) -> Result<()>;
    /// Publishes a new resource, with WebDAV Overwrite set to F.
    fn move_path(&mut self, from: &str, to: &str) -> Result<()>;
    fn head_size(&mut self, path: &str) -> Result<u64>;
    fn mkcol_all(&mut self, dir: &str) -> Result<()>;
}

#[derive(Debug)]
pub struct KoofrWebDavTransport<C> {
    client: C,
    workspace_id: String,
    device_id: String,
    root: String,
    last_sequence: u64,
}

impl<C: WebDavClient> KoofrWebDavTransport<C> {
    pub fn new(client: C, workspace_id: &str, device_id: &str) -> Result<Self> {
        validate_path_component(workspace_id)?;
        validate_path_component(device_id)?;
        Ok(Self {
            client,
            workspace_id: String::from(workspace_id),
            device_id: String::from(device_id),
            root: String::from("/lyo/sync/v1"),
            last_sequence: 0,
        })
    }

    pub fn client(&self) -> &C {
        &self.client
    }

    pub fn client_mut(&mut self) -> &mut C {
        &mut self.client
    }

    pub fn into_client(self) -> C {
        self.client
    }

    fn workspace_root(&self) -> String {
        format!("{}/{}/devices", self.root, self.workspace_id)
    }

    fn own_segments_dir(&self) -> String {
        format!("{}/{}/segments", self.workspace_root(), self.device_id)
    }

    fn own_checkpoints_dir(&self) -> String {
        format!("{}/{}/checkpoints", self.workspace_root(), self.device_id)
    }

    fn own_cursors_path(&self) -> String {
        format!("{}/{}/cursors.json", self.workspace_root(), self.device_id)
    }

    fn blobs_root(&self) -> String {
        format!("{}/{}/blobs", self.root, self.workspace_id)
    }

    fn publish_atomic(&mut self, final_path: &str, bytes: &[u8]) -> Result<()> {
        let parent = final_path
            .rsplit_once('/')
            .map(|value| value.0)
            .ok_or_else(|| CoreError::InvalidInput(String::from("invalid WebDAV path")))?;
        self.client.mkcol_all(parent)?;
        let temporary = format!("{parent}/.tmp-{}", ulid::Ulid::new());
        self.client.put_bytes(&temporary, bytes)?;
        let expected = u64::try_from(bytes.len())
            .map_err(|_| CoreError::InvalidInput(String::from("segment is too large")))?;
        if self.client.head_size(&temporary)? != expected {
            return Err(CoreError::Integrity(String::from(
                "temporary WebDAV size mismatch",
            )));
        }
        self.client.move_path(&temporary, final_path)?;
        if self.client.head_size(final_path)? != expected {
            return Err(CoreError::Integrity(String::from(
                "published WebDAV size mismatch",
            )));
        }
        Ok(())
    }

    pub fn write_checkpoint(
        &mut self,
        timestamp_ms: i64,
        docset_hash: &str,
        payload: &[u8],
    ) -> Result<String> {
        if timestamp_ms < 0 {
            return Err(CoreError::InvalidInput(String::from(
                "checkpoint timestamp must be non-negative",
            )));
        }
        validate_sha256(docset_hash)?;
        let path = format!(
            "{}/{timestamp_ms}-{docset_hash}.lckp",
            self.own_checkpoints_dir()
        );
        self.publish_atomic(&path, payload)?;
        Ok(path)
    }

    pub fn write_cursors(&mut self, cursors: &BTreeMap<String, String>) -> Result<String> {
        for (peer, cursor) in cursors {
            validate_path_component(peer)?;
            if cursor.contains('\0') {
                return Err(CoreError::InvalidInput(String::from("invalid sync cursor")));
            }
        }
        let bytes =
            serde_json::to_vec(cursors).map_err(|error| CoreError::Storage(error.to_string()))?;
        let path = self.own_cursors_path();
        self.publish_atomic(&path, &bytes)?;
        Ok(path)
    }

    fn encode_segment(batch: &SyncBatch) -> Result<Vec<u8>> {
        let json =
            serde_json::to_vec(batch).map_err(|error| CoreError::Storage(error.to_string()))?;
        let compressed = zstd::stream::encode_all(json.as_slice(), 3).map_err(map_io)?;
        let mut content = Vec::with_capacity(5 + compressed.len() + 32);
        content.extend_from_slice(b"LSEG");
        content.push(1);
        content.extend_from_slice(&compressed);
        let digest = Sha256::digest(&content);
        content.extend_from_slice(&digest);
        Ok(content)
    }

    fn decode_segment(bytes: &[u8]) -> Result<SyncBatch> {
        if bytes.len() < 37 || bytes.get(..4) != Some(b"LSEG") || bytes.get(4) != Some(&1) {
            return Err(CoreError::Integrity(String::from("invalid LSEG header")));
        }
        let split = bytes.len().saturating_sub(32);
        let (content, checksum) = bytes.split_at(split);
        let expected = Sha256::digest(content);
        if checksum != expected.as_slice() {
            return Err(CoreError::ChecksumMismatch);
        }
        let payload = content
            .get(5..)
            .ok_or_else(|| CoreError::Integrity(String::from("truncated LSEG payload")))?;
        let json = zstd::stream::decode_all(payload).map_err(map_io)?;
        serde_json::from_slice(&json)
            .map_err(|_| CoreError::Integrity(String::from("invalid LSEG JSON")))
    }

    fn parse_segment_name(name: &str) -> Option<(u64, &str)> {
        if !name.ends_with(".lseg") || name.starts_with(".tmp-") {
            return None;
        }
        let (seq, batch) = name.split_once('-')?;
        if seq.len() != 12 || !seq.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let batch_id = batch.strip_suffix(".lseg")?;
        if validate_path_component(batch_id).is_err() {
            return None;
        }
        Some((seq.parse().ok()?, batch_id))
    }

    fn parse_cursor(cursor: Option<&String>) -> u64 {
        cursor
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0)
    }
}

impl<C: WebDavClient> SyncTransport for KoofrWebDavTransport<C> {
    fn channel(&self) -> SyncChannel {
        SyncChannel::Koofr
    }

    fn health(&mut self) -> Result<ChannelHealth> {
        self.client.mkcol_all(&self.own_segments_dir())?;
        self.client.list_dir(&self.workspace_root())?;
        Ok(ChannelHealth {
            healthy: true,
            read_only: false,
            min_client_version: None,
            detail: String::from("ok"),
        })
    }

    fn put_blob(&mut self, sha256: &str, bytes: &[u8]) -> Result<()> {
        validate_sha256(sha256)?;
        if sha256_hex(bytes) != sha256 {
            return Err(CoreError::ChecksumMismatch);
        }
        let prefix = sha256
            .get(..2)
            .ok_or_else(|| CoreError::InvalidInput(String::from("invalid blob hash")))?;
        let final_path = format!("{}/{prefix}/{sha256}", self.blobs_root());
        match self.client.get_bytes(&final_path) {
            Ok(existing) if sha256_hex(&existing) == sha256 => Ok(()),
            Ok(_) => Err(CoreError::ChecksumMismatch),
            Err(CoreError::NotFound) => self.publish_atomic(&final_path, bytes),
            Err(error) => Err(error),
        }
    }

    fn get_blob(&mut self, sha256: &str) -> Result<Vec<u8>> {
        validate_sha256(sha256)?;
        let prefix = sha256
            .get(..2)
            .ok_or_else(|| CoreError::InvalidInput(String::from("invalid blob hash")))?;
        let bytes = self
            .client
            .get_bytes(&format!("{}/{prefix}/{sha256}", self.blobs_root()))?;
        if sha256_hex(&bytes) != sha256 {
            return Err(CoreError::ChecksumMismatch);
        }
        Ok(bytes)
    }

    fn push_batch(&mut self, batch: &SyncBatch) -> Result<String> {
        validate_path_component(&batch.batch_id)?;
        if batch.device_id != self.device_id {
            return Err(CoreError::InvalidInput(String::from(
                "batch device does not own transport",
            )));
        }
        let dir = self.own_segments_dir();
        self.client.mkcol_all(&dir)?;
        let names = self.client.list_dir(&dir)?;
        if let Some((sequence, name)) = names.iter().find_map(|name| {
            let (sequence, batch_id) = Self::parse_segment_name(name)?;
            (batch_id == batch.batch_id).then_some((sequence, name))
        }) {
            let path = format!("{dir}/{name}");
            let existing = Self::decode_segment(&self.client.get_bytes(&path)?)?;
            if existing != *batch {
                return Err(CoreError::Integrity(String::from(
                    "batch ID already published with different content",
                )));
            }
            self.last_sequence = self.last_sequence.max(sequence);
            return Ok(path);
        }
        let next = names
            .iter()
            .filter_map(|name| Self::parse_segment_name(name).map(|value| value.0))
            .max()
            .unwrap_or(0)
            .max(self.last_sequence)
            .saturating_add(1);
        if next > 999_999_999_999 {
            return Err(CoreError::Integrity(String::from(
                "Koofr sequence limit reached",
            )));
        }
        let final_path = format!("{dir}/{next:012}-{}.lseg", batch.batch_id);
        let bytes = Self::encode_segment(batch)?;
        self.publish_atomic(&final_path, &bytes)?;
        self.last_sequence = next;
        Ok(final_path)
    }

    fn pull_batches(&mut self, cursors: &BTreeMap<String, String>) -> Result<PullBatchesOutput> {
        let mut devices = self.client.list_dir(&self.workspace_root())?;
        devices.sort_unstable();
        devices.dedup();
        let mut batches = Vec::new();
        let mut next_cursors = BTreeMap::new();
        for peer in devices {
            let peer = peer.trim_end_matches('/').to_owned();
            if peer == self.device_id || validate_path_component(&peer).is_err() {
                continue;
            }
            let segments = format!("{}/{peer}/segments", self.workspace_root());
            let current = Self::parse_cursor(cursors.get(&peer));
            let names = match self.client.list_dir(&segments) {
                Ok(names) => names,
                Err(CoreError::NotFound) => continue,
                Err(error) => return Err(error),
            };
            let mut entries = names
                .into_iter()
                .filter_map(|name| {
                    let sequence = Self::parse_segment_name(&name).map(|value| value.0);
                    sequence.map(|value| (name, value))
                })
                .filter(|(_, seq)| *seq > current)
                .collect::<Vec<_>>();
            entries.sort_by_key(|value| value.1);
            if entries.windows(2).any(|pair| {
                pair.first()
                    .zip(pair.last())
                    .is_some_and(|(left, right)| left.1 == right.1 && left.0 != right.0)
            }) {
                return Err(CoreError::Integrity(String::from(
                    "duplicate Koofr sequence",
                )));
            }
            let mut latest = current;
            for (name, seq) in entries {
                if seq <= latest {
                    continue;
                }
                if seq != latest.saturating_add(1) {
                    break;
                }
                let bytes = self.client.get_bytes(&format!("{segments}/{name}"))?;
                let batch = Self::decode_segment(&bytes)?;
                let (_, id) = Self::parse_segment_name(&name)
                    .ok_or_else(|| CoreError::Integrity(String::from("invalid segment name")))?;
                if batch.batch_id != id || batch.device_id != peer {
                    return Err(CoreError::Integrity(String::from(
                        "segment identity mismatch",
                    )));
                }
                for hash in &batch.blob_refs {
                    validate_sha256(hash)?;
                }
                batches.push(PulledBatch {
                    peer: peer.clone(),
                    cursor: seq.to_string(),
                    batch,
                });
                latest = seq;
            }
            if latest > current {
                next_cursors.insert(peer, latest.to_string());
            }
        }
        Ok(PullBatchesOutput {
            batches,
            next_cursors,
            read_only: false,
            min_client_version: None,
        })
    }

    fn publish_cursors(&mut self, cursors: &BTreeMap<String, String>) -> Result<()> {
        self.write_cursors(cursors).map(|_| ())
    }
}

fn validate_path_component(value: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 128
        || value.starts_with('.')
        || value.contains('/')
        || value.contains('\\')
        || value.contains('\0')
        || value
            .bytes()
            .any(|byte| !(byte.is_ascii_alphanumeric() || b"._-".contains(&byte)))
    {
        return Err(CoreError::InvalidInput(String::from(
            "invalid path component",
        )));
    }
    Ok(())
}

fn validate_sha256(value: &str) -> Result<()> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(CoreError::InvalidInput(String::from("invalid blob hash")));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use lyo_sync_proto::SyncEntry;

    struct Dummy;

    impl WebDavClient for Dummy {
        fn list_dir(&mut self, _dir: &str) -> Result<Vec<String>> {
            Err(CoreError::Io(String::from("unused")))
        }
        fn get_bytes(&mut self, _path: &str) -> Result<Vec<u8>> {
            Err(CoreError::Io(String::from("unused")))
        }
        fn put_bytes(&mut self, _path: &str, _bytes: &[u8]) -> Result<()> {
            Err(CoreError::Io(String::from("unused")))
        }
        fn move_path(&mut self, _from: &str, _to: &str) -> Result<()> {
            Err(CoreError::Io(String::from("unused")))
        }
        fn head_size(&mut self, _path: &str) -> Result<u64> {
            Err(CoreError::Io(String::from("unused")))
        }
        fn mkcol_all(&mut self, _dir: &str) -> Result<()> {
            Err(CoreError::Io(String::from("unused")))
        }
    }

    #[test]
    fn lseg_round_trip_and_checksum_guard() {
        let batch = SyncBatch {
            batch_id: String::from("batch"),
            device_id: String::from("device"),
            entries: vec![SyncEntry {
                doc_id: String::from("doc"),
                schema_version: 1,
                update_bytes: vec![1, 2, 3],
            }],
            blob_refs: Vec::new(),
        };
        let encoded = KoofrWebDavTransport::<Dummy>::encode_segment(&batch);
        assert!(encoded.is_ok());
        let encoded = encoded.unwrap_or_default();
        let decoded = KoofrWebDavTransport::<Dummy>::decode_segment(&encoded);
        assert!(decoded.is_ok());
        if let Ok(decoded) = decoded {
            assert_eq!(decoded, batch);
        }
        let mut damaged = encoded;
        if let Some(value) = damaged.get_mut(8) {
            *value ^= 1;
        }
        assert!(matches!(
            KoofrWebDavTransport::<Dummy>::decode_segment(&damaged),
            Err(CoreError::ChecksumMismatch)
        ));
    }
}
