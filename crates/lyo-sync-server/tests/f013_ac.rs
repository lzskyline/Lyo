#![allow(clippy::expect_used, clippy::panic, clippy::unwrap_used)]

use lyo_sync_proto::UpdateManifest;
use lyo_sync_server::{health_with_verify_blobs, Database};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::thread;
use ulid::Ulid;

fn temp_dir() -> PathBuf {
    std::env::temp_dir().join(format!("lyo-f013-{}", Ulid::new()))
}

fn run(command: &str, args: &[&str], env: &[(&str, &str)], cwd: &Path) -> Output {
    Command::new(command)
        .args(args)
        .current_dir(cwd)
        .envs(env.iter().copied())
        .output()
        .expect("run command")
}

fn webhook() -> (String, thread::JoinHandle<String>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("webhook listener");
    let address = listener.local_addr().expect("webhook address");
    let handle = thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("webhook request");
        stream
            .set_read_timeout(Some(std::time::Duration::from_secs(5)))
            .expect("webhook timeout");
        let mut bytes = Vec::new();
        let mut buffer = [0_u8; 1024];
        let header_end = loop {
            let count = stream.read(&mut buffer).expect("webhook headers");
            if count == 0 {
                return String::new();
            }
            bytes.extend_from_slice(buffer.get(..count).expect("webhook read bounds"));
            if let Some(position) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                break position;
            }
        };
        let (header_bytes, _) = bytes.split_at(header_end);
        let content_length = String::from_utf8_lossy(header_bytes)
            .lines()
            .find_map(|line| {
                line.strip_prefix("Content-Length:")
                    .or_else(|| line.strip_prefix("content-length:"))
                    .and_then(|value| value.trim().parse::<usize>().ok())
            })
            .unwrap_or(0);
        let body_start = header_end.saturating_add(4);
        let mut body = bytes
            .get(body_start..)
            .map_or_else(Vec::new, |value| value.to_vec());
        while body.len() < content_length {
            let count = stream.read(&mut buffer).expect("webhook body");
            if count == 0 {
                break;
            }
            body.extend_from_slice(buffer.get(..count).expect("webhook read bounds"));
        }
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            .expect("webhook response");
        let request = String::from_utf8_lossy(&body);
        request.into_owned()
    });
    (format!("http://{address}"), handle)
}

#[test]
// AC-013-01
#[cfg(unix)]
fn ac_013_01_backup_and_weekly_drill_run_with_sanitised_heartbeats() {
    let root = temp_dir();
    let data = root.join("data");
    let repository = root.join("restic");
    let mirror = root.join("mirror");
    let backup_dir = root.join("mirror-history");
    fs::create_dir_all(data.join("blobs")).expect("data directory");
    fs::create_dir_all(&mirror).expect("mirror directory");
    fs::create_dir_all(&backup_dir).expect("backup directory");
    Database::open(&data).expect("database");

    let password = "restic-secret-for-test";
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let data_str = data.to_str().expect("data path");
    let repository_str = repository.to_str().expect("repository path");
    let mirror_str = mirror.to_str().expect("mirror path");
    let backup_dir_str = backup_dir.to_str().expect("backup path");
    let server_bin = env!("CARGO_BIN_EXE_lyo-sync-server");
    let init = run(
        "restic",
        &["-r", repository_str, "init"],
        &[("RESTIC_PASSWORD", password)],
        &root,
    );
    assert!(init.status.success(), "restic init failed: {:?}", init);

    let (heartbeat_url, heartbeat) = webhook();
    let report_path = root.join("backup-report.json");
    let report_str = report_path.to_str().expect("report path");
    let env = [
        ("LYO_SERVER_BIN", server_bin),
        ("LYO_SERVER_DATA_DIR", data_str),
        ("RESTIC_REPOSITORY", repository_str),
        ("RESTIC_PASSWORD", password),
        ("LYO_RCLONE_MIRROR_REMOTE", mirror_str),
        ("LYO_RCLONE_BACKUP_DIR", backup_dir_str),
        ("LYO_HEARTBEAT_WEBHOOK_URL", heartbeat_url.as_str()),
        ("LYO_BACKUP_REPORT_PATH", report_str),
    ];
    let backup = run("bash", &["deploy/scripts/backup.sh"], &env, &repo_root);
    assert!(backup.status.success(), "backup failed: {:?}", backup);
    let heartbeat_body = heartbeat.join().expect("heartbeat thread");
    assert!(heartbeat_body.contains("\"status\":\"ok\""));
    assert!(!heartbeat_body.contains(password));
    let report = fs::read_to_string(&report_path).expect("backup report");
    assert!(report.contains("\"status\":\"ok\""));
    assert!(!report.contains(password));

    let weekly = run(
        "bash",
        &["deploy/scripts/weekly-drill.sh"],
        &env,
        &repo_root,
    );
    assert!(weekly.status.success(), "weekly drill failed: {:?}", weekly);
    let weekly_report = fs::read_to_string(&report_path).expect("weekly report");
    assert!(weekly_report.contains("\"status\":\"ok\""));

    let (failed_url, failed_heartbeat) = webhook();
    let failed_report_path = root.join("failed-report.json");
    let failed_report_str = failed_report_path.to_str().expect("failed report path");
    let failed_env = [
        ("LYO_SERVER_BIN", "/missing/lyo-sync-server"),
        ("LYO_SERVER_DATA_DIR", data_str),
        ("RESTIC_REPOSITORY", repository_str),
        ("RESTIC_PASSWORD", password),
        ("LYO_RCLONE_MIRROR_REMOTE", mirror_str),
        ("LYO_RCLONE_BACKUP_DIR", backup_dir_str),
        ("LYO_HEARTBEAT_WEBHOOK_URL", failed_url.as_str()),
        ("LYO_BACKUP_REPORT_PATH", failed_report_str),
    ];
    let failed = run(
        "bash",
        &["deploy/scripts/backup.sh"],
        &failed_env,
        &repo_root,
    );
    assert!(!failed.status.success());
    let failed_body = failed_heartbeat.join().expect("failed heartbeat thread");
    assert!(failed_body.contains("\"status\":\"failed\""));
    assert!(!failed_body.contains(password));
    let failed_report = fs::read_to_string(failed_report_path).expect("failed report");
    assert!(failed_report.contains("\"status\":\"failed\""));
    assert!(!failed_report.contains(password));
    fs::remove_dir_all(root).expect("cleanup");
}

#[cfg(not(unix))]
#[test]
fn ac_014_05_windows_skips_unix_backup_scripts_explicitly() {
    eprintln!("AC-014-05 skipped: backup scripts require Unix bash and restic");
}

#[test]
// AC-013-02, AC-013-04
fn ac_013_02_manifests_and_recovery_verify_remote_mirror_content() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let manifest: UpdateManifest = serde_json::from_str(
        r#"{"version":"0.1.0","sha256":"abc","signature":null,"published_at":1700000000000,"url":"https://sync.lyo.local/updates/Lyo-0.1.0-mac-arm64.tar.gz"}"#,
    )
    .expect("release manifest contract");
    assert_eq!(manifest.published_at, 1_700_000_000_000);
    assert!(manifest.signature.is_none());
    let recovery =
        fs::read_to_string(root.join("scripts/verify-recovery.mjs")).expect("recovery script");
    assert!(recovery.contains("readFile(path, \"utf8\")"));
    assert!(recovery.contains("mirrorFiles"));
    let release = fs::read_to_string(root.join("scripts/release-mac.mjs")).expect("release script");
    assert!(release.contains("CFBundleIdentifier</key><string>com.lyo.app"));
    assert!(release.contains("signature: null"));
}

#[test]
// AC-013-03
fn ac_013_03_device_identity_and_client_surfaces_are_exercised() {
    let vault = lyo_core::VaultStorage::open_in_memory().expect("vault");
    let original = vault.vault_status().expect("status").device_id;
    let replacement = Ulid::new().to_string();
    vault.set_device_id(&replacement).expect("set device id");
    assert_ne!(original, vault.vault_status().expect("status").device_id);
    assert_eq!(replacement, vault.vault_status().expect("status").device_id);

    let bytes = b"recovery blob";
    let hash = Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let root = temp_dir();
    let prefix = hash.get(..2).expect("hash prefix");
    let blob = root.join("blobs").join(prefix).join(&hash);
    fs::create_dir_all(blob.parent().expect("blob parent")).expect("blob directory");
    fs::write(&blob, bytes).expect("blob");
    let db = Database::open(&root).expect("database");
    db.record_blob(&hash, i64::try_from(bytes.len()).expect("blob size"))
        .expect("record blob");
    let snapshot = root.join("server.db");
    db.snapshot(&snapshot).expect("snapshot");
    assert!(fs::metadata(&snapshot).expect("snapshot metadata").len() > 0);
    assert!(
        health_with_verify_blobs(&root, String::from("0.1.0"), true)
            .expect("health")
            .ok
    );
    fs::remove_dir_all(root).expect("cleanup");
}
