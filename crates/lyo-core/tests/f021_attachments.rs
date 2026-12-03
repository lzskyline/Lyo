#![allow(clippy::expect_used)]

use lyo_core::blobs::{
    copy_attachment_to_downloads, materialize_attachment, sanitize_attachment_name, BlobStore,
};
use lyo_core::VaultStorage;
use std::fs;
use std::path::PathBuf;
use ulid::Ulid;

struct Sandbox(PathBuf);

impl Sandbox {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("lyo-f021-{}", Ulid::new()));
        fs::create_dir(&root).expect("temporary root");
        Self(root)
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
// AC-021-01
fn ac_021_01_sanitizes_file_names_and_truncates_at_utf8_boundaries() {
    assert_eq!(sanitize_attachment_name("  斜/线\\\0.pdf\r\n "), "斜线.pdf");
    for name in ["", ".", " .. ", "/\\\0\t"] {
        assert_eq!(sanitize_attachment_name(name), "attachment");
    }
    assert_eq!(
        sanitize_attachment_name(&format!("a{}", "中".repeat(100))).len(),
        253
    );
    assert_eq!(sanitize_attachment_name("CON.txt"), "_CON.txt");
}

#[test]
fn ac_021_01_blob_metadata_requires_both_cas_file_and_database_row() {
    let sandbox = Sandbox::new();
    let vault = VaultStorage::open_in_memory().expect("vault");
    let bytes = b"attachment";
    let meta = vault
        .put_blob(&sandbox.0, bytes, "text/plain", None, None)
        .expect("put blob");
    assert_eq!(
        vault.get_blob(&sandbox.0, &meta.sha256).expect("blob"),
        bytes
    );
    assert_eq!(
        vault
            .get_blob_meta(&sandbox.0, &meta.sha256)
            .expect("metadata"),
        Some(meta.clone())
    );
    let empty_vault = VaultStorage::open_in_memory().expect("empty vault");
    assert_eq!(
        empty_vault
            .get_blob_meta(&sandbox.0, &meta.sha256)
            .expect("no row"),
        None
    );
    let path = BlobStore::new(sandbox.0.clone())
        .path_for(&meta.sha256)
        .expect("CAS path");
    fs::remove_file(path).expect("remove test blob");
    assert_eq!(
        vault
            .get_blob_meta(&sandbox.0, &meta.sha256)
            .expect("no file"),
        None
    );
    assert!(vault.get_blob_meta(&sandbox.0, "../document").is_err());
}

#[test]
fn ac_021_01_materializes_idempotently_and_repairs_an_incomplete_cache_file() {
    let sandbox = Sandbox::new();
    let blobs = sandbox.0.join("blobs");
    let cache = sandbox.0.join("cache");
    let vault = VaultStorage::open_in_memory().expect("vault");
    let bytes = b"complete attachment";
    let meta = vault
        .put_blob(&blobs, bytes, "text/plain", None, None)
        .expect("put blob");
    let read =
        || materialize_attachment(&blobs, &cache, &meta.sha256, "文/件.txt").expect("materialize");
    let path = read();
    assert_eq!(path, cache.join("open").join(&meta.sha256).join("文件.txt"));
    let before = fs::metadata(&path)
        .expect("metadata")
        .modified()
        .expect("mtime");
    assert_eq!(path, read());
    assert_eq!(
        before,
        fs::metadata(&path)
            .expect("metadata")
            .modified()
            .expect("unchanged mtime")
    );
    fs::write(&path, b"partial").expect("partial file");
    assert_eq!(path, read());
    assert_eq!(fs::read(path).expect("materialized bytes"), bytes);
    assert!(
        materialize_attachment(&blobs, &cache, &meta.sha256.to_uppercase(), "file.txt").is_err()
    );
}

#[test]
fn ac_021_01_downloads_publish_atomically_without_overwriting_names() {
    let sandbox = Sandbox::new();
    let blobs = sandbox.0.join("blobs");
    let downloads = sandbox.0.join("Downloads");
    fs::create_dir(&downloads).expect("downloads");
    let vault = VaultStorage::open_in_memory().expect("vault");
    let bytes = b"downloaded attachment";
    let meta = vault
        .put_blob(&blobs, bytes, "text/plain", None, None)
        .expect("put blob");
    let first = downloads.join("记录.txt");
    fs::write(&first, b"previous file").expect("existing download");
    let download = || {
        copy_attachment_to_downloads(&blobs, &downloads, &meta.sha256, "记录.txt")
            .expect("download")
    };
    let (one, two) = std::thread::scope(|scope| {
        let one = scope.spawn(download);
        let two = scope.spawn(download);
        (one.join().expect("worker"), two.join().expect("worker"))
    });
    let mut saved = [one, two];
    saved.sort();
    assert_eq!(
        saved,
        [
            downloads.join("记录 (1).txt"),
            downloads.join("记录 (2).txt")
        ]
    );
    for path in saved {
        assert_eq!(fs::read(path).expect("verified bytes"), bytes);
    }
    assert_eq!(fs::read(first).expect("original bytes"), b"previous file");
    assert_eq!(
        fs::read_dir(&downloads).expect("download entries").count(),
        3
    );

    let long = format!("{}.pdf", "a".repeat(251));
    copy_attachment_to_downloads(&blobs, &downloads, &meta.sha256, &long).expect("long filename");
    let renamed = copy_attachment_to_downloads(&blobs, &downloads, &meta.sha256, &long)
        .expect("long filename available");
    assert!(renamed.ends_with(format!("{} (1).pdf", "a".repeat(247))));
}
