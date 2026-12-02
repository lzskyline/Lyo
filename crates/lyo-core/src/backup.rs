//! Local rolling snapshots backed by SQLite VACUUM INTO and zstd.

use crate::storage::{map_io, now_ms, sha256_hex, VaultStorage};
use crate::{CoreError, Result};
use rusqlite::Connection;
use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

pub trait WebDavUploadSink {
    fn put_bytes(&mut self, path: &str, bytes: &[u8]) -> Result<()>;
    fn move_path(&mut self, from: &str, to: &str) -> Result<()>;
    fn head_size(&mut self, path: &str) -> Result<u64>;
}

impl VaultStorage {
    pub fn upload_local_snapshot_atomic(
        &self,
        snapshot_path: &Path,
        device_id: &str,
        sink: &mut impl WebDavUploadSink,
    ) -> Result<()> {
        prepare_snapshot_upload(snapshot_path, device_id)?.publish(sink)?;
        self.record_successful_backup(now_ms())
    }

    pub fn record_successful_backup(&self, timestamp: i64) -> Result<()> {
        self.set_backup_timestamp("last_backup_at", timestamp)
    }

    fn set_backup_timestamp(&self, key: &str, timestamp: i64) -> Result<()> {
        let storage_error = |error: rusqlite::Error| CoreError::Storage(error.to_string());
        let tx = self.conn.unchecked_transaction().map_err(storage_error)?;
        tx.execute(
            "INSERT INTO meta(key,value) VALUES(?1,?2)
             ON CONFLICT(key) DO UPDATE SET value=MAX(CAST(meta.value AS INTEGER), excluded.value)",
            rusqlite::params![key, timestamp],
        )
        .map_err(storage_error)?;
        tx.commit().map_err(storage_error)
    }

    pub fn create_local_snapshot(
        &self,
        snapshots_dir: &Path,
        timestamp_ms: i64,
    ) -> Result<PathBuf> {
        if timestamp_ms < 0 {
            return Err(CoreError::InvalidInput(
                "invalid snapshot timestamp".to_owned(),
            ));
        }
        fs::create_dir_all(snapshots_dir).map_err(map_io)?;
        let temporary = snapshots_dir.join(format!(".lyo-{timestamp_ms}.sqlite.tmp"));
        let _ = fs::remove_file(&temporary);
        let escaped = temporary
            .to_str()
            .map(|value| value.replace('\'', "''"))
            .ok_or_else(|| {
                CoreError::InvalidInput("snapshot path is not valid UTF-8".to_owned())
            })?;
        self.conn
            .execute_batch(&format!("VACUUM INTO '{escaped}'"))
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let verify =
            Connection::open(&temporary).map_err(|error| CoreError::Storage(error.to_string()))?;
        let integrity: String = verify
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        if !integrity.eq_ignore_ascii_case("ok") {
            let _ = fs::remove_file(&temporary);
            return Err(CoreError::Integrity(
                "snapshot integrity check failed".to_owned(),
            ));
        }
        let mut input = fs::File::open(&temporary).map_err(map_io)?;
        let mut database = Vec::new();
        input.read_to_end(&mut database).map_err(map_io)?;
        let compressed = zstd::stream::encode_all(database.as_slice(), 3).map_err(map_io)?;
        let snapshot_path = snapshots_dir.join(format!("lyo-{timestamp_ms}.db.zst"));
        let checksum_path = checksum_path(&snapshot_path);
        let temporary_snapshot = snapshot_path.with_extension("db.zst.tmp");
        let temporary_checksum = checksum_path.with_extension("sha256.tmp");
        let checksum = sha256_hex(&compressed);
        fs::write(&temporary_snapshot, &compressed).map_err(map_io)?;
        fs::rename(&temporary_snapshot, &snapshot_path).map_err(map_io)?;
        fs::write(&temporary_checksum, format!("{checksum}\n")).map_err(map_io)?;
        fs::rename(&temporary_checksum, &checksum_path).map_err(map_io)?;
        fs::remove_file(&temporary).map_err(map_io)?;
        cleanup_snapshots(snapshots_dir)?;
        self.set_backup_timestamp("last_snapshot_at", timestamp_ms)?;
        Ok(snapshot_path)
    }

    pub fn restore_local_snapshot(snapshot_path: &Path, target_db: &Path) -> Result<()> {
        restore_local_snapshot(snapshot_path, target_db)
    }
}

pub struct SnapshotUpload {
    base: String,
    name: String,
    checksum_name: String,
    snapshot: Vec<u8>,
    checksum: String,
}

pub fn prepare_snapshot_upload(snapshot_path: &Path, device_id: &str) -> Result<SnapshotUpload> {
    if device_id.is_empty()
        || !device_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(CoreError::InvalidInput(String::from("invalid device id")));
    }
    let timestamp = snapshot_timestamp(snapshot_path)
        .ok_or_else(|| CoreError::InvalidInput(String::from("invalid snapshot name")))?;
    let snapshot = fs::read(snapshot_path).map_err(map_io)?;
    let checksum = fs::read_to_string(checksum_path(snapshot_path)).map_err(map_io)?;
    if checksum.trim() != sha256_hex(&snapshot) {
        return Err(CoreError::ChecksumMismatch);
    }
    Ok(SnapshotUpload {
        base: format!("/lyo/backup/devices/{device_id}"),
        name: format!("lyo-{timestamp}.db.zst"),
        checksum_name: format!("lyo-{timestamp}.db.sha256"),
        snapshot,
        checksum,
    })
}

impl SnapshotUpload {
    pub fn publish(&self, sink: &mut impl WebDavUploadSink) -> Result<()> {
        let mut staged = Vec::new();
        for (name, bytes) in [
            (&self.checksum_name, self.checksum.as_bytes()),
            (&self.name, self.snapshot.as_slice()),
        ] {
            let temporary = format!("{}/.tmp-{}", self.base, upload_nonce());
            let destination = format!("{}/{name}", self.base);
            let size = bytes.len() as u64;
            sink.put_bytes(&temporary, bytes)?;
            verify_remote_size(sink, &temporary, size)?;
            staged.push((temporary, destination, size));
        }
        // The database becomes visible after its checksum has been published.
        for (temporary, destination, size) in staged {
            sink.move_path(&temporary, &destination)?;
            verify_remote_size(sink, &destination, size)?;
        }
        Ok(())
    }
}

fn upload_nonce() -> String {
    let high = crate::new_random_peer_id();
    let low = crate::new_random_peer_id();
    // RFC 9562 UUID v4 variant and version bits.
    format!(
        "{:08x}-{:04x}-{:04x}-{:04x}-{:012x}",
        high >> 32,
        (high >> 16) & 0xffff,
        (high & 0x0fff) | 0x4000,
        (low >> 48) & 0x3fff | 0x8000,
        low & 0xffff_ffff_ffff,
    )
}

fn verify_remote_size(sink: &mut impl WebDavUploadSink, path: &str, size: u64) -> Result<()> {
    if sink.head_size(path)? != size {
        return Err(CoreError::Integrity(String::from(
            "WebDAV upload size mismatch",
        )));
    }
    Ok(())
}

pub fn restore_local_snapshot(snapshot_path: &Path, target_db: &Path) -> Result<()> {
    let compressed = fs::read(snapshot_path).map_err(map_io)?;
    let expected = fs::read_to_string(checksum_path(snapshot_path)).map_err(map_io)?;
    let expected = expected.trim();
    if expected != sha256_hex(&compressed) {
        return Err(CoreError::ChecksumMismatch);
    }
    let database = zstd::stream::decode_all(compressed.as_slice()).map_err(map_io)?;
    let temporary = target_db.with_extension("restore.tmp");
    fs::write(&temporary, database).map_err(map_io)?;
    let verify =
        Connection::open(&temporary).map_err(|error| CoreError::Storage(error.to_string()))?;
    let integrity: String = verify
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .map_err(|error| CoreError::Storage(error.to_string()))?;
    if !integrity.eq_ignore_ascii_case("ok") {
        let _ = fs::remove_file(&temporary);
        return Err(CoreError::Integrity(
            "restored snapshot integrity check failed".to_owned(),
        ));
    }
    drop(verify);
    if target_db.exists() {
        fs::remove_file(target_db).map_err(map_io)?;
    }
    fs::rename(&temporary, target_db).map_err(map_io)
}

fn checksum_path(snapshot_path: &Path) -> PathBuf {
    snapshot_path.with_extension("sha256")
}

fn cleanup_snapshots(snapshots_dir: &Path) -> Result<()> {
    let mut candidates = Vec::new();
    for entry in fs::read_dir(snapshots_dir).map_err(map_io)? {
        let path = entry.map_err(map_io)?.path();
        if path.extension().and_then(|value| value.to_str()) != Some("zst") {
            continue;
        }
        if let Some(timestamp) = snapshot_timestamp(&path) {
            candidates.push((timestamp, path));
        }
    }
    candidates.sort_by_key(|left| std::cmp::Reverse(left.0));
    let mut keep = HashSet::new();
    for (_, path) in candidates.iter().take(48) {
        keep.insert(path.clone());
    }
    let mut days = HashSet::new();
    for (timestamp, path) in &candidates {
        if keep.contains(path) {
            continue;
        }
        let day = timestamp / 86_400_000;
        if days.len() < 14 && days.insert(day) {
            keep.insert(path.clone());
        }
    }
    for (_, path) in candidates {
        if keep.contains(&path) {
            continue;
        }
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(checksum_path(&path));
    }
    Ok(())
}

fn snapshot_timestamp(path: &Path) -> Option<i64> {
    let name = path.file_name()?.to_str()?;
    let value = name.strip_prefix("lyo-")?.strip_suffix(".db.zst")?;
    value.parse().ok()
}

#[allow(dead_code)]
fn _now_for_backup() -> i64 {
    now_ms()
}
