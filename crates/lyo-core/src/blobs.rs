//! Local content-addressed blobs and diagram SVG cache helpers.

use crate::storage::{map_io, now_ms, sha256_hex, VaultStorage};
use crate::{CoreError, Result};
use rusqlite::{params, OptionalExtension};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use ulid::Ulid;

const ATTACHMENT_NAME_BYTES: usize = 255;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LandingMethod {
    Rename,
    HardLink,
}

pub fn land_file(source: &Path, target: &Path, method: LandingMethod) -> Result<()> {
    land_with(source, target, method, |from, to| match method {
        LandingMethod::Rename => fs::rename(from, to),
        LandingMethod::HardLink => fs::hard_link(from, to),
    })
}

pub(crate) fn land_with<F>(
    source: &Path,
    target: &Path,
    method: LandingMethod,
    primary: F,
) -> Result<()>
where
    F: FnOnce(&Path, &Path) -> std::io::Result<()>,
{
    match method {
        LandingMethod::Rename => match primary(source, target) {
            Ok(()) => Ok(()),
            Err(_) => {
                let parent = target
                    .parent()
                    .ok_or_else(|| CoreError::InvalidInput("invalid landing target".to_owned()))?;
                let temporary = parent.join(format!(".lyo-retry-{}.tmp", Ulid::new()));
                let result = copy_create_new(source, &temporary).and_then(|()| {
                    match fs::rename(&temporary, target) {
                        Ok(()) => {}
                        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                            fs::remove_file(target).map_err(map_io)?;
                            fs::rename(&temporary, target).map_err(map_io)?;
                        }
                        Err(error) => return Err(map_io(error)),
                    }
                    fs::remove_file(source).map_err(map_io)
                });
                if result.is_err() {
                    let _ = fs::remove_file(&temporary);
                }
                result
            }
        },
        LandingMethod::HardLink => match primary(source, target) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Err(map_io(error)),
            Err(_) => {
                copy_create_new(source, target)?;
                if fs::remove_file(source).is_err() {
                    return Ok(());
                }
                Ok(())
            }
        },
    }
}

pub(crate) fn publish_rename(source: &Path, target: &Path) -> Result<()> {
    land_with(source, target, LandingMethod::Rename, |from, to| {
        fs::rename(from, to)
    })
}

pub(crate) fn publish_hard_link(source: &Path, target: &Path) -> Result<()> {
    land_with(source, target, LandingMethod::HardLink, |from, to| {
        fs::hard_link(from, to)
    })
}

fn copy_create_new(source: &Path, target: &Path) -> Result<()> {
    let mut input = File::open(source).map_err(map_io)?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)
        .map_err(map_io)?;
    std::io::copy(&mut input, &mut output).map_err(map_io)?;
    output.sync_all().map_err(map_io)
}

pub fn sanitize_attachment_name(name: &str) -> String {
    let mut name: String = name
        .chars()
        .filter(|&character| {
            !character.is_control()
                && !matches!(
                    character,
                    '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*'
                )
        })
        .collect();
    name.truncate(name.floor_char_boundary(ATTACHMENT_NAME_BYTES));
    let name = name
        .trim_start()
        .trim_end_matches(|c: char| c.is_whitespace() || c == '.');
    if name.is_empty() {
        return "attachment".to_owned();
    }
    // DOS device names are reserved even with an extension.
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|suffix| {
                matches!(
                    suffix,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
    {
        let end = name.floor_char_boundary(ATTACHMENT_NAME_BYTES - 1);
        return format!("_{}", name.get(..end).unwrap_or_default());
    }
    name.to_owned()
}

pub fn materialize_attachment(
    blobs_root: &Path,
    cache_root: &Path,
    sha256: &str,
    name: &str,
) -> Result<PathBuf> {
    let source = BlobStore::new(blobs_root.to_path_buf()).path_for(sha256)?;
    let directory = cache_root.join("open").join(sha256);
    let path = directory.join(sanitize_attachment_name(name));
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() => {
            if sha256_hex(&fs::read(&path).map_err(map_io)?) == sha256 {
                return Ok(path);
            }
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(map_io(error)),
    }
    let bytes = read_blob(&source, sha256)?;
    fs::create_dir_all(&directory).map_err(map_io)?;
    with_blob_temp(&directory, &bytes, |temp| {
        publish_rename(temp, &path)?;
        Ok(path)
    })
}

pub fn copy_attachment_to_downloads(
    blobs_root: &Path,
    downloads_dir: &Path,
    sha256: &str,
    name: &str,
) -> Result<PathBuf> {
    let source = BlobStore::new(blobs_root.to_path_buf()).path_for(sha256)?;
    let bytes = read_blob(&source, sha256)?;
    let name = sanitize_attachment_name(name);
    let (stem, extension) = name
        .rsplit_once('.')
        .filter(|(stem, _)| !stem.is_empty())
        .unwrap_or((&name, ""));
    fs::create_dir_all(downloads_dir).map_err(map_io)?;
    with_blob_temp(downloads_dir, &bytes, |temp| {
        for number in 0..=u32::MAX {
            let candidate = if number == 0 {
                name.clone()
            } else {
                let suffix = format!(" ({number})");
                let available = ATTACHMENT_NAME_BYTES - suffix.len();
                let extension_end = extension.floor_char_boundary(available - 1);
                let extension = extension.get(..extension_end).unwrap_or_default();
                let extension_len = extension.len() + usize::from(!extension.is_empty());
                let stem_end = stem.floor_char_boundary(available - extension_len);
                let stem = stem.get(..stem_end).unwrap_or_default();
                if extension.is_empty() {
                    format!("{stem}{suffix}")
                } else {
                    format!("{stem}{suffix}.{extension}")
                }
            };
            let path = downloads_dir.join(candidate);
            // Linking the complete temporary file publishes it atomically,
            // and fails if another download already claimed this name.
            match publish_hard_link(temp, &path) {
                Ok(()) => return Ok(path),
                Err(_) if path.exists() => {}
                Err(error) => return Err(error),
            }
        }
        Err(CoreError::Io("no available download filename".to_owned()))
    })
}

fn with_blob_temp<T>(
    directory: &Path,
    bytes: &[u8],
    publish: impl FnOnce(&Path) -> Result<T>,
) -> Result<T> {
    let temporary = directory.join(format!(".lyo-{}.tmp", Ulid::new()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(map_io)?;
    let written = write_and_sync(&mut file, bytes);
    drop(file);
    let result = written.and_then(|()| publish(&temporary));
    let _ = fs::remove_file(&temporary);
    result
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobMeta {
    pub sha256: String,
    pub mime: String,
    pub size: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub present: bool,
    pub uploaded_vps: bool,
    pub uploaded_koofr: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct BlobStore {
    root: PathBuf,
}

impl BlobStore {
    pub fn new(blobs_root: PathBuf) -> Self {
        Self { root: blobs_root }
    }

    pub fn path_for(&self, sha256: &str) -> Result<PathBuf> {
        validate_sha256(sha256)?;
        let prefix: String = sha256.chars().take(2).collect();
        Ok(self.root.join(prefix).join(sha256))
    }

    pub fn write(&self, bytes: &[u8], sha256: &str) -> Result<PathBuf> {
        let path = self.path_for(sha256)?;
        if path.exists() {
            let existing = fs::read(&path).map_err(map_io)?;
            if sha256_hex(&existing) != sha256 {
                return Err(CoreError::ChecksumMismatch);
            }
            return Ok(path);
        }
        let parent = path
            .parent()
            .ok_or_else(|| CoreError::InvalidInput("invalid blob root".to_owned()))?;
        fs::create_dir_all(parent).map_err(map_io)?;
        with_blob_temp(parent, bytes, |temp| {
            if path.exists() {
                read_blob(&path, sha256)?;
            } else {
                publish_rename(temp, &path)?;
            }
            Ok(())
        })?;
        Ok(path)
    }
}

impl VaultStorage {
    pub fn put_blob(
        &self,
        blobs_root: &Path,
        bytes: &[u8],
        mime: &str,
        width: Option<u32>,
        height: Option<u32>,
    ) -> Result<BlobMeta> {
        if mime.contains('\0') || mime.trim().is_empty() {
            return Err(CoreError::InvalidInput("invalid MIME type".to_owned()));
        }
        let sha256 = sha256_hex(bytes);
        let path = BlobStore::new(blobs_root.to_path_buf()).write(bytes, &sha256)?;
        let size = u64::try_from(bytes.len())
            .map_err(|_| CoreError::InvalidInput("blob is too large".to_owned()))?;
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        tx.execute(
            "INSERT INTO blobs(sha256,mime,size,width,height,present,created_at)
             VALUES(?1,?2,?3,?4,?5,1,?6)
             ON CONFLICT(sha256) DO UPDATE SET present=1,mime=excluded.mime,size=excluded.size,
               width=COALESCE(blobs.width,excluded.width),height=COALESCE(blobs.height,excluded.height)",
            params![sha256, mime, i64::try_from(size).unwrap_or(i64::MAX), width, height, now_ms()],
        )
        .map_err(|error| CoreError::Storage(error.to_string()))?;
        let meta = tx
            .query_row(
                "SELECT sha256,mime,size,width,height,present,uploaded_vps,uploaded_koofr,created_at FROM blobs WHERE sha256=?1",
                params![sha256],
                blob_from_row,
            )
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        tx.commit()
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        if !path.exists() {
            return Err(CoreError::Io("blob was not persisted".to_owned()));
        }
        Ok(meta)
    }

    pub fn get_blob(&self, blobs_root: &Path, sha256: &str) -> Result<Vec<u8>> {
        let path = BlobStore::new(blobs_root.to_path_buf()).path_for(sha256)?;
        read_blob(&path, sha256)
    }

    pub fn get_blob_meta(&self, blobs_root: &Path, sha256: &str) -> Result<Option<BlobMeta>> {
        let path = BlobStore::new(blobs_root.to_path_buf()).path_for(sha256)?;
        let meta = self
            .conn
            .query_row(
                "SELECT sha256,mime,size,width,height,present,uploaded_vps,uploaded_koofr,created_at FROM blobs WHERE sha256=?1",
                params![sha256],
                blob_from_row,
            )
            .optional()
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let Some(mut meta) = meta else {
            return Ok(None);
        };
        match fs::symlink_metadata(path) {
            Ok(file) if file.is_file() && file.len() == meta.size => {
                meta.present = true;
                Ok(Some(meta))
            }
            Ok(_) => Ok(None),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(map_io(error)),
        }
    }

    pub fn list_pending_blob_uploads(&self, channel: &str) -> Result<Vec<BlobMeta>> {
        let column = upload_column(channel)?;
        let sql = format!("SELECT sha256,mime,size,width,height,present,uploaded_vps,uploaded_koofr,created_at FROM blobs WHERE present=1 AND {column}=0 ORDER BY created_at,sha256");
        let mut statement = self
            .conn
            .prepare(&sql)
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let rows = statement
            .query_map([], blob_from_row)
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let mut result = Vec::new();
        for row in rows {
            result.push(row.map_err(|error| CoreError::Storage(error.to_string()))?);
        }
        Ok(result)
    }

    pub fn mark_blob_uploaded(&self, sha256: &str, channel: &str) -> Result<()> {
        validate_sha256(sha256)?;
        let column = upload_column(channel)?;
        let sql = format!("UPDATE blobs SET {column}=1 WHERE sha256=?1");
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        tx.execute(&sql, params![sha256])
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        if tx.changes() == 0 {
            return Err(CoreError::NotFound);
        }
        tx.commit()
            .map_err(|error| CoreError::Storage(error.to_string()))
    }

    pub(crate) fn blob_uploaded(&self, sha256: &str, channel: &str) -> Result<bool> {
        validate_sha256(sha256)?;
        let column = upload_column(channel)?;
        self.conn
            .query_row(
                &format!("SELECT {column} FROM blobs WHERE sha256=?1 AND present=1"),
                params![sha256],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| CoreError::Storage(error.to_string()))?
            .ok_or(CoreError::NotFound)
    }

    pub fn get_diagram_svg(&self, cache_key: &str) -> Result<Option<String>> {
        validate_cache_key(cache_key)?;
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let svg = tx
            .query_row(
                "SELECT svg FROM diagram_cache WHERE cache_key=?1",
                params![cache_key],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        if svg.is_some() {
            tx.execute(
                "UPDATE diagram_cache SET last_used_at=?1 WHERE cache_key=?2",
                params![now_ms(), cache_key],
            )
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        }
        tx.commit()
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        Ok(svg)
    }

    pub fn put_diagram_svg(&self, cache_key: &str, engine: &str, svg: &str) -> Result<()> {
        validate_cache_key(cache_key)?;
        if engine.contains('\0') || svg.contains('\0') {
            return Err(CoreError::InvalidInput(
                "diagram cache contains NUL".to_owned(),
            ));
        }
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        tx.execute(
            "INSERT INTO diagram_cache(cache_key,engine,svg,last_used_at) VALUES(?1,?2,?3,?4)
             ON CONFLICT(cache_key) DO UPDATE SET engine=excluded.engine,svg=excluded.svg,last_used_at=excluded.last_used_at",
            params![cache_key, engine, svg, now_ms()],
        )
        .map_err(|error| CoreError::Storage(error.to_string()))?;
        tx.commit()
            .map_err(|error| CoreError::Storage(error.to_string()))
    }

    pub fn prune_diagram_cache(&self, max_entries: usize) -> Result<usize> {
        let max_entries = i64::try_from(max_entries)
            .map_err(|_| CoreError::InvalidInput("cache limit is too large".to_owned()))?;
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let mut statement = tx
            .prepare("SELECT cache_key FROM diagram_cache ORDER BY last_used_at DESC,cache_key DESC LIMIT -1 OFFSET ?1")
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let rows = statement
            .query_map(params![max_entries], |row| row.get::<_, String>(0))
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        let mut keys = Vec::new();
        for row in rows {
            keys.push(row.map_err(|error| CoreError::Storage(error.to_string()))?);
        }
        drop(statement);
        for key in &keys {
            tx.execute("DELETE FROM diagram_cache WHERE cache_key=?1", params![key])
                .map_err(|error| CoreError::Storage(error.to_string()))?;
        }
        tx.commit()
            .map_err(|error| CoreError::Storage(error.to_string()))?;
        Ok(keys.len())
    }
}

fn read_blob(path: &Path, sha256: &str) -> Result<Vec<u8>> {
    let bytes = fs::read(path).map_err(map_io)?;
    if sha256_hex(&bytes) != sha256 {
        return Err(CoreError::ChecksumMismatch);
    }
    Ok(bytes)
}

fn blob_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<BlobMeta> {
    let size = row.get::<_, i64>(2)?;
    Ok(BlobMeta {
        sha256: row.get(0)?,
        mime: row.get(1)?,
        size: u64::try_from(size).unwrap_or(0),
        width: row.get(3)?,
        height: row.get(4)?,
        present: row.get::<_, i64>(5)? != 0,
        uploaded_vps: row.get::<_, i64>(6)? != 0,
        uploaded_koofr: row.get::<_, i64>(7)? != 0,
        created_at: row.get(8)?,
    })
}

fn write_and_sync(file: &mut File, bytes: &[u8]) -> Result<()> {
    file.write_all(bytes).map_err(map_io)?;
    file.sync_all().map_err(map_io)
}

fn validate_sha256(value: &str) -> Result<()> {
    let valid = value.len() == 64
        && value
            .chars()
            .all(|character| character.is_ascii_hexdigit() && !character.is_ascii_uppercase());
    if valid {
        Ok(())
    } else {
        Err(CoreError::InvalidInput(
            "invalid SHA-256 identifier".to_owned(),
        ))
    }
}

#[cfg(test)]
#[allow(clippy::items_after_test_module, clippy::expect_used)]
mod landing_tests {
    use super::*;

    fn sandbox(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("lyo-landing-{label}-{}", Ulid::new()));
        fs::create_dir_all(&path).expect("sandbox");
        path
    }

    #[test]
    // AC-014-04
    fn ac_014_04_hard_link_failure_falls_back_without_clobbering() {
        let root = sandbox("hard-link");
        let source = root.join("source");
        let target = root.join("target");
        fs::write(&source, b"new").expect("source");
        fs::write(&target, b"old").expect("target");
        assert!(land_with(
            &source,
            &target,
            LandingMethod::HardLink,
            |_source, _target| { Err(std::io::Error::other("injected hard link failure")) }
        )
        .is_err());
        assert_eq!(fs::read(&target).expect("target bytes"), b"old");
        fs::write(&source, b"new").expect("source");
        let fresh = root.join("fresh");
        land_with(
            &source,
            &fresh,
            LandingMethod::HardLink,
            |_source, _target| Err(std::io::Error::other("injected hard link failure")),
        )
        .expect("copy fallback");
        assert_eq!(fs::read(&fresh).expect("fresh bytes"), b"new");
        assert!(!source.exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    // AC-014-04
    fn ac_014_04_rename_failure_uses_copy_fallback() {
        let root = sandbox("rename");
        let source = root.join("source");
        let target = root.join("target");
        fs::write(&source, b"payload").expect("source");
        land_with(
            &source,
            &target,
            LandingMethod::Rename,
            |_source, _target| Err(std::io::Error::other("injected rename failure")),
        )
        .expect("rename fallback");
        assert_eq!(fs::read(&target).expect("target bytes"), b"payload");
        assert!(!source.exists());
        fs::write(&source, b"new").expect("source");
        fs::write(&target, b"existing").expect("target");
        land_with(
            &source,
            &target,
            LandingMethod::Rename,
            |_source, _target| Err(std::io::Error::other("injected rename failure")),
        )
        .expect("rename overwrite fallback");
        assert_eq!(fs::read(&target).expect("target bytes"), b"new");
        assert!(!source.exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    // AC-014-04
    fn ac_014_04_rename_landing_overwrites_an_existing_file() {
        let root = sandbox("rename-overwrite");
        let source = root.join("source");
        let target = root.join("target");
        fs::write(&source, b"new").expect("source");
        fs::write(&target, b"old").expect("target");
        land_file(&source, &target, LandingMethod::Rename).expect("overwrite");
        assert_eq!(fs::read(&target).expect("target bytes"), b"new");
        assert!(!source.exists());
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    // AC-014-04
    fn ac_014_04_rename_landing_replaces_a_symlink_without_following_it() {
        use std::os::unix::fs::symlink;
        let root = sandbox("rename-symlink");
        let source = root.join("source");
        let target = root.join("target");
        let pointed = root.join("pointed");
        fs::write(&source, b"new").expect("source");
        fs::write(&pointed, b"old").expect("pointed");
        symlink(&pointed, &target).expect("symlink");
        land_file(&source, &target, LandingMethod::Rename).expect("replace symlink");
        assert!(fs::symlink_metadata(&target)
            .expect("target metadata")
            .file_type()
            .is_file());
        assert_eq!(fs::read(&target).expect("target bytes"), b"new");
        assert_eq!(fs::read(&pointed).expect("pointed bytes"), b"old");
        let _ = fs::remove_dir_all(root);
    }
}

fn upload_column(channel: &str) -> Result<&'static str> {
    match channel {
        "vps" => Ok("uploaded_vps"),
        "koofr" => Ok("uploaded_koofr"),
        _ => Err(CoreError::InvalidInput("invalid blob channel".to_owned())),
    }
}

fn validate_cache_key(value: &str) -> Result<()> {
    if value.is_empty() || value.contains('\0') {
        Err(CoreError::InvalidInput(
            "invalid diagram cache key".to_owned(),
        ))
    } else {
        Ok(())
    }
}

pub fn health() -> bool {
    true
}
