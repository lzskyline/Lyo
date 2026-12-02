use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use futures_util::{SinkExt, Stream, StreamExt};
use loro::{ExportMode, LoroDoc};
use lyo_core::VaultStorage;
use lyo_sync_proto::{
    Handshake, PairRequest, PushRequest, SyncBatch, SyncEntry, UpdateManifest, WsClientMessage,
    WsServerMessage,
};
use lyo_sync_server::{backup_mirror, AppState, Database};
use sha2::Digest;
use std::{
    fs,
    path::{Path, PathBuf},
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
};
use tower::util::ServiceExt;
use ulid::Ulid;

fn temp_dir() -> PathBuf {
    std::env::temp_dir().join(format!("lyo-f011-{}", Ulid::new()))
}

fn state_for(path: &Path) -> (std::sync::Arc<Database>, Router) {
    let db = Database::open(path);
    assert!(db.is_ok());
    let db = db.unwrap_or_else(|_| unreachable!());
    let state = AppState::new(
        db.clone(),
        String::from("1.0.0"),
        UpdateManifest {
            version: String::from("1.2.3"),
            url: String::from("https://example.invalid/client"),
            sha256: String::from("abc"),
            signature: None,
            published_at: 1,
        },
    );
    (db, state.router())
}

#[test]
// AC-011-01
fn ac_011_01_cli_account_is_singleton_and_credentials_are_hashed() {
    let path = temp_dir();
    let db = Database::open(&path);
    assert!(db.is_ok());
    let db = db.unwrap_or_else(|_| unreachable!());
    let first = db.register_account("alice");
    assert!(first.is_ok());
    let code = first
        .ok()
        .map(|value| value.pairing_code)
        .unwrap_or_default();
    assert!(code.contains('.'));
    let second = db.register_account("alice");
    assert!(second.is_err());
    let database = fs::read(path.join("server.db"));
    assert!(database.is_ok());
    let database = database.unwrap_or_default();
    assert!(!String::from_utf8_lossy(&database).contains(code.as_str()));
    let secret_len = code.split_once('.').map(|(_, secret)| secret.len());
    assert_eq!(secret_len, Some(43));
    let _ = fs::remove_dir_all(path);
}

#[test]
// AC-011-01
fn ac_011_01_backup_mirror_rebuilds_nested_tree_from_seq_order() {
    let server_path = temp_dir();
    let source_path = temp_dir();
    let source = VaultStorage::open_in_memory();
    assert!(source.is_ok());
    let source = source.unwrap_or_else(|_| unreachable!());
    let markdown_root = source_path.join("input");
    assert!(fs::create_dir_all(markdown_root.join("Parent")).is_ok());
    assert!(fs::write(markdown_root.join("Parent.md"), "# Parent\n\n父页面").is_ok());
    assert!(fs::write(markdown_root.join("Parent/Child.md"), "# Child\n\n子页面").is_ok());
    assert!(source
        .import_markdown_path(&markdown_root, None, &source_path.join("blobs"))
        .is_ok());

    let db = Database::open(&server_path);
    assert!(db.is_ok());
    let db = db.unwrap_or_else(|_| unreachable!());
    let workspace = source.load_document_state("workspace");
    assert!(workspace.is_ok());
    let workspace_doc =
        LoroDoc::from_snapshot(&workspace.unwrap_or_else(|_| unreachable!()).snapshot);
    assert!(workspace_doc.is_ok());
    let workspace_update = workspace_doc
        .unwrap_or_else(|_| unreachable!())
        .export(ExportMode::all_updates());
    assert!(workspace_update.is_ok());
    assert!(db
        .push(&PushRequest {
            batch: SyncBatch {
                batch_id: String::from("workspace-batch"),
                device_id: String::from("mirror-device"),
                entries: vec![SyncEntry {
                    doc_id: String::from("workspace"),
                    schema_version: 1,
                    update_bytes: workspace_update.unwrap_or_default(),
                }],
                blob_refs: Vec::new(),
            },
        })
        .is_ok());
    for (index, page) in source
        .list_tree()
        .unwrap_or_default()
        .into_iter()
        .enumerate()
    {
        let state = source.load_document_state(&page.doc_id);
        assert!(state.is_ok());
        let document = LoroDoc::from_snapshot(&state.unwrap_or_else(|_| unreachable!()).snapshot);
        assert!(document.is_ok());
        let update = document
            .unwrap_or_else(|_| unreachable!())
            .export(ExportMode::all_updates());
        assert!(update.is_ok());
        assert!(db
            .push(&PushRequest {
                batch: SyncBatch {
                    batch_id: format!("page-batch-{index}"),
                    device_id: String::from("mirror-device"),
                    entries: vec![SyncEntry {
                        doc_id: page.doc_id,
                        schema_version: 1,
                        update_bytes: update.unwrap_or_default(),
                    }],
                    blob_refs: Vec::new(),
                },
            })
            .is_ok());
    }
    let output = server_path.join("mirror");
    assert!(backup_mirror(&server_path, &output).is_ok());
    assert!(output.join("Parent.md").is_file());
    assert!(output.join("Parent/Child.md").is_file());
    assert!(!server_path.join("mirror-vault.db").exists());
    let _ = fs::remove_dir_all(server_path);
    let _ = fs::remove_dir_all(source_path);
}

#[tokio::test]
// AC-011-02
async fn ac_011_02_http_pair_blob_push_pull_and_idempotency() {
    let path = temp_dir();
    let (db, app) = state_for(&path);
    let issued = db.register_account("alice");
    assert!(issued.is_ok());
    let pairing = issued
        .ok()
        .map(|value| value.pairing_code)
        .unwrap_or_default();
    let expired = db.issue_pairing_code();
    assert!(expired.is_ok());
    let expired = expired.unwrap_or_else(|_| unreachable!()).pairing_code;
    let expired_id = expired
        .split_once('.')
        .map(|(code_id, _)| String::from(code_id))
        .unwrap_or_default();
    let raw_connection = rusqlite::Connection::open(path.join("server.db"));
    assert!(raw_connection.is_ok());
    let raw_connection = raw_connection.unwrap_or_else(|_| unreachable!());
    assert!(raw_connection
        .execute(
            "UPDATE pairing_codes SET expires_at=0 WHERE code_id=?1",
            rusqlite::params![expired_id]
        )
        .is_ok());
    assert!(db
        .pair(PairRequest {
            pairing_code: expired,
            device_name: String::from("expired"),
            client_version: String::from("1.0.0"),
        })
        .is_err());
    let paired = db.pair(PairRequest {
        pairing_code: pairing,
        device_name: String::from("laptop"),
        client_version: String::from("1.0.0"),
    });
    assert!(paired.is_ok());
    let paired = paired.ok();
    assert!(paired.is_some());
    let paired = paired.unwrap_or_else(|| unreachable!());
    let body = b"hello blob".to_vec();
    let digest = sha2::Sha256::digest(&body);
    let sha = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let request = Request::builder()
        .method("PUT")
        .uri(format!("/v1/blobs/{sha}"))
        .header("authorization", format!("Bearer {}", paired.token))
        .header("x-lyo-client-version", "1.0.0")
        .body(Body::from(body.clone()));
    assert!(request.is_ok());
    let response = app
        .clone()
        .oneshot(request.unwrap_or_else(|_| unreachable!()))
        .await;
    assert!(response.is_ok());
    assert_eq!(
        response.ok().map(|value| value.status()),
        Some(StatusCode::OK)
    );
    let bad_hash_request = Request::builder()
        .method("PUT")
        .uri(format!("/v1/blobs/{}", "0".repeat(64)))
        .header("authorization", format!("Bearer {}", paired.token))
        .header("x-lyo-client-version", "1.0.0")
        .body(Body::from(body.clone()));
    assert!(bad_hash_request.is_ok());
    let bad_hash_response = app
        .clone()
        .oneshot(bad_hash_request.unwrap_or_else(|_| unreachable!()))
        .await;
    assert_eq!(
        bad_hash_response.ok().map(|value| value.status()),
        Some(StatusCode::BAD_REQUEST)
    );
    let missing_blob_batch = PushRequest {
        batch: SyncBatch {
            batch_id: String::from("missing-blob"),
            device_id: paired.device_id.clone(),
            entries: vec![SyncEntry {
                doc_id: String::from("doc-1"),
                schema_version: 1,
                update_bytes: vec![1],
            }],
            blob_refs: vec!["0".repeat(64)],
        },
    };
    let missing_blob_request = Request::builder()
        .method("POST")
        .uri("/v1/sync/push")
        .header("authorization", format!("Bearer {}", paired.token))
        .header("x-lyo-client-version", "1.0.0")
        .header("content-type", "application/json")
        .body(Body::from(
            serde_json::to_vec(&missing_blob_batch).unwrap_or_default(),
        ));
    assert!(missing_blob_request.is_ok());
    let missing_blob_response = app
        .clone()
        .oneshot(missing_blob_request.unwrap_or_else(|_| unreachable!()))
        .await;
    assert_eq!(
        missing_blob_response.ok().map(|value| value.status()),
        Some(StatusCode::CONFLICT)
    );
    let invalid_ref_batch = PushRequest {
        batch: SyncBatch {
            batch_id: String::from("invalid-ref"),
            device_id: paired.device_id.clone(),
            entries: Vec::new(),
            blob_refs: vec![String::from("../../../../etc/passwd")],
        },
    };
    let invalid_ref_request = Request::builder()
        .method("POST")
        .uri("/v1/sync/push")
        .header("authorization", format!("Bearer {}", paired.token))
        .header("x-lyo-client-version", "1.0.0")
        .header("content-type", "application/json")
        .body(Body::from(
            serde_json::to_vec(&invalid_ref_batch).unwrap_or_default(),
        ));
    assert!(invalid_ref_request.is_ok());
    let invalid_ref_response = app
        .clone()
        .oneshot(invalid_ref_request.unwrap_or_else(|_| unreachable!()))
        .await;
    assert_eq!(
        invalid_ref_response.ok().map(|value| value.status()),
        Some(StatusCode::BAD_REQUEST)
    );
    let anonymous_request = Request::builder()
        .method("POST")
        .uri("/v1/sync/push")
        .header("content-type", "application/json")
        .body(Body::from(
            serde_json::to_vec(&missing_blob_batch).unwrap_or_default(),
        ));
    assert!(anonymous_request.is_ok());
    let anonymous_response = app
        .clone()
        .oneshot(anonymous_request.unwrap_or_else(|_| unreachable!()))
        .await;
    assert_eq!(
        anonymous_response.ok().map(|value| value.status()),
        Some(StatusCode::UNAUTHORIZED)
    );
    let batch = SyncBatch {
        batch_id: String::from("batch-1"),
        device_id: paired.device_id.clone(),
        entries: vec![SyncEntry {
            doc_id: String::from("doc-1"),
            schema_version: 1,
            update_bytes: vec![1, 2, 3],
        }],
        blob_refs: vec![sha.clone()],
    };
    let json = serde_json::to_vec(&PushRequest {
        batch: batch.clone(),
    })
    .unwrap_or_default();
    let request = Request::builder()
        .method("POST")
        .uri("/v1/sync/push")
        .header("authorization", format!("Bearer {}", paired.token))
        .header("x-lyo-client-version", "1.0.0")
        .header("content-type", "application/json")
        .body(Body::from(json.clone()));
    assert!(request.is_ok());
    let response = app
        .clone()
        .oneshot(request.unwrap_or_else(|_| unreachable!()))
        .await;
    assert!(response.is_ok());
    let response = response.ok();
    assert_eq!(
        response.as_ref().map(|value| value.status()),
        Some(StatusCode::OK)
    );
    let conflict = PushRequest {
        batch: SyncBatch {
            batch_id: String::from("batch-1"),
            device_id: paired.device_id.clone(),
            entries: vec![SyncEntry {
                doc_id: String::from("doc-1"),
                schema_version: 1,
                update_bytes: vec![9, 9, 9],
            }],
            blob_refs: vec![sha.clone()],
        },
    };
    let conflict_request = Request::builder()
        .method("POST")
        .uri("/v1/sync/push")
        .header("authorization", format!("Bearer {}", paired.token))
        .header("x-lyo-client-version", "1.0.0")
        .header("content-type", "application/json")
        .body(Body::from(
            serde_json::to_vec(&conflict).unwrap_or_default(),
        ));
    assert!(conflict_request.is_ok());
    let conflict_response = app
        .clone()
        .oneshot(conflict_request.unwrap_or_else(|_| unreachable!()))
        .await;
    assert_eq!(
        conflict_response.ok().map(|value| value.status()),
        Some(StatusCode::CONFLICT)
    );
    let second = PushRequest {
        batch: SyncBatch {
            batch_id: String::from("batch-2"),
            device_id: paired.device_id.clone(),
            entries: vec![SyncEntry {
                doc_id: String::from("doc-2"),
                schema_version: 1,
                update_bytes: vec![4, 5, 6],
            }],
            blob_refs: vec![sha.clone()],
        },
    };
    let second_request = Request::builder()
        .method("POST")
        .uri("/v1/sync/push")
        .header("authorization", format!("Bearer {}", paired.token))
        .header("x-lyo-client-version", "1.0.0")
        .header("content-type", "application/json")
        .body(Body::from(serde_json::to_vec(&second).unwrap_or_default()));
    assert!(second_request.is_ok());
    let second_response = app
        .clone()
        .oneshot(second_request.unwrap_or_else(|_| unreachable!()))
        .await;
    assert_eq!(
        second_response.ok().map(|value| value.status()),
        Some(StatusCode::OK)
    );
    let paged_request = Request::builder()
        .method("GET")
        .uri("/v1/sync/pull?after_seq=0&limit=1")
        .header("authorization", format!("Bearer {}", paired.token))
        .header("x-lyo-client-version", "1.0.0")
        .body(Body::empty());
    assert!(paged_request.is_ok());
    let paged_response = app
        .clone()
        .oneshot(paged_request.unwrap_or_else(|_| unreachable!()))
        .await;
    let paged_response = paged_response.unwrap_or_else(|error| match error {});
    let paged_body = to_bytes(paged_response.into_body(), 1024 * 1024).await;
    assert!(paged_body.is_ok());
    if let Ok(paged_body) = paged_body {
        assert!(String::from_utf8_lossy(&paged_body).contains("\"has_more\":true"));
    }
    let manifest_request = Request::builder()
        .method("GET")
        .uri("/updates/latest.json")
        .body(Body::empty());
    assert!(manifest_request.is_ok());
    let manifest_response = app
        .clone()
        .oneshot(manifest_request.unwrap_or_else(|_| unreachable!()))
        .await;
    assert_eq!(
        manifest_response.ok().map(|value| value.status()),
        Some(StatusCode::OK)
    );
    for path_name in ["/admin", "/login"] {
        let route_request = Request::builder()
            .method("GET")
            .uri(path_name)
            .body(Body::empty());
        assert!(route_request.is_ok());
        let route_response = app
            .clone()
            .oneshot(route_request.unwrap_or_else(|_| unreachable!()))
            .await;
        assert_eq!(
            route_response.ok().map(|value| value.status()),
            Some(StatusCode::NOT_FOUND)
        );
    }
    let request = Request::builder()
        .method("POST")
        .uri("/v1/sync/push")
        .header("authorization", format!("Bearer {}", paired.token))
        .header("x-lyo-client-version", "1.0.0")
        .header("content-type", "application/json")
        .body(Body::from(json));
    assert!(request.is_ok());
    let response = app
        .clone()
        .oneshot(request.unwrap_or_else(|_| unreachable!()))
        .await;
    assert!(response.is_ok());
    let response = response.ok();
    assert_eq!(
        response.as_ref().map(|value| value.status()),
        Some(StatusCode::OK)
    );
    let request = Request::builder()
        .method("GET")
        .uri("/v1/sync/pull?after_seq=0&limit=10")
        .header("authorization", format!("Bearer {}", paired.token))
        .header("x-lyo-client-version", "0.1.0")
        .body(Body::empty());
    assert!(request.is_ok());
    let response = app
        .oneshot(request.unwrap_or_else(|_| unreachable!()))
        .await;
    assert!(response.is_ok());
    let response = response.ok();
    assert_eq!(
        response.as_ref().map(|value| value.status()),
        Some(StatusCode::OK)
    );
    if let Some(response) = response {
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await;
        assert!(bytes.is_ok());
        if let Ok(bytes) = bytes {
            assert!(String::from_utf8_lossy(&bytes).contains("batch-1"));
        }
    }
    let raw_connection = rusqlite::Connection::open(path.join("server.db"));
    assert!(raw_connection.is_ok());
    let raw_connection = raw_connection.unwrap_or_else(|_| unreachable!());
    assert!(raw_connection
        .execute("UPDATE updates SET batch_id='tampered' WHERE seq=1", [])
        .is_err());
    assert!(raw_connection
        .execute("DELETE FROM updates WHERE seq=1", [])
        .is_err());
    let _ = fs::remove_dir_all(path);
}

#[tokio::test]
// AC-011-03
async fn ac_011_03_revoked_device_is_unauthorized_and_old_client_is_read_only() {
    let path = temp_dir();
    let (db, app) = state_for(&path);
    let issued = db.register_account("alice");
    assert!(issued.is_ok());
    let pairing = issued
        .ok()
        .map(|value| value.pairing_code)
        .unwrap_or_default();
    let paired = db.pair(PairRequest {
        pairing_code: pairing,
        device_name: String::from("old"),
        client_version: String::from("0.1.0"),
    });
    assert!(paired.is_ok());
    let paired = paired.unwrap_or_else(|_| unreachable!());
    let batch = PushRequest {
        batch: SyncBatch {
            batch_id: String::from("old-batch"),
            device_id: paired.device_id.clone(),
            entries: Vec::new(),
            blob_refs: Vec::new(),
        },
    };
    let body = serde_json::to_vec(&batch).unwrap_or_default();
    let request = Request::builder()
        .method("POST")
        .uri("/v1/sync/push")
        .header("authorization", format!("Bearer {}", paired.token))
        .header("x-lyo-client-version", "0.1.0")
        .header("content-type", "application/json")
        .body(Body::from(body));
    assert!(request.is_ok());
    let response = app
        .clone()
        .oneshot(request.unwrap_or_else(|_| unreachable!()))
        .await;
    assert!(response.is_ok());
    assert_eq!(
        response.ok().map(|value| value.status()),
        Some(StatusCode::UPGRADE_REQUIRED)
    );
    let revoked = db.revoke_device(&paired.device_id);
    assert!(revoked.is_ok());
    let request = Request::builder()
        .method("GET")
        .uri("/v1/sync/pull")
        .header("authorization", format!("Bearer {}", paired.token))
        .header("x-lyo-client-version", "1.0.0")
        .body(Body::empty());
    assert!(request.is_ok());
    let response = app
        .oneshot(request.unwrap_or_else(|_| unreachable!()))
        .await;
    assert!(response.is_ok());
    assert_eq!(
        response.ok().map(|value| value.status()),
        Some(StatusCode::UNAUTHORIZED)
    );
    let _ = fs::remove_dir_all(path);
}

#[test]
// AC-011-04
fn ac_011_04_deployment_assets_have_no_web_admin_route() {
    let dockerfile = include_str!("../../../deploy/Dockerfile");
    let compose = include_str!("../../../deploy/docker-compose.yml");
    let caddyfile = include_str!("../../../deploy/Caddyfile");
    let readme = include_str!("../../../deploy/README.md");
    assert!(dockerfile.contains("lyo-sync-server"));
    assert!(compose.contains("caddy"));
    assert!(caddyfile.contains("reverse_proxy"));
    assert!(readme.contains("account register"));
    assert!(!caddyfile.contains("/admin"));
    assert!(!caddyfile.contains("/login"));
}

async fn next_ws_message<S>(socket: &mut S) -> Option<WsServerMessage>
where
    S: Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    loop {
        let item = tokio::time::timeout(std::time::Duration::from_secs(5), socket.next())
            .await
            .ok()??;
        let message = item.ok()?;
        if matches!(message, Message::Close(_)) {
            return None;
        }
        if let Message::Text(text) = message {
            if let Ok(parsed) = serde_json::from_str::<WsServerMessage>(&text) {
                return Some(parsed);
            }
        }
    }
}

async fn connect_device(
    address: std::net::SocketAddr,
    token: &str,
    _device_id: &str,
    version: &str,
) -> Option<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
> {
    let mut last_error = None;
    for _ in 0..50 {
        let mut request = format!("ws://{address}/v1/sync/ws")
            .into_client_request()
            .ok()?;
        request.headers_mut().insert(
            "authorization",
            http::HeaderValue::from_str(&format!("Bearer {token}")).ok()?,
        );
        request.headers_mut().insert(
            "x-lyo-client-version",
            http::HeaderValue::from_str(version).ok()?,
        );
        match connect_async(request).await {
            Ok((socket, _)) => return Some(socket),
            Err(error) => last_error = Some(error.to_string()),
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    eprintln!("websocket connection failed: {last_error:?}");
    None
}

#[tokio::test]
// AC-011-03
async fn ac_011_03_real_listener_broadcasts_versions_and_revocations() {
    let path = temp_dir();
    let (db, app) = state_for(&path);
    let issued = db.register_account("alice");
    assert!(issued.is_ok());
    let first_code = issued.map(|value| value.pairing_code).unwrap_or_default();
    let first = db.pair(PairRequest {
        pairing_code: first_code,
        device_name: String::from("first"),
        client_version: String::from("1.0.0"),
    });
    assert!(first.is_ok());
    let first = first.unwrap_or_else(|_| unreachable!());
    let second_code = db.issue_pairing_code().map(|value| value.pairing_code);
    assert!(second_code.is_ok());
    let second = db.pair(PairRequest {
        pairing_code: second_code.unwrap_or_default(),
        device_name: String::from("second"),
        client_version: String::from("1.0.0"),
    });
    assert!(second.is_ok());
    let second = second.unwrap_or_else(|_| unreachable!());

    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .ok();
    assert!(listener.is_some());
    let listener = listener.unwrap_or_else(|| unreachable!());
    let address = listener.local_addr();
    assert!(address.is_ok());
    let address = address.unwrap_or_else(|_| unreachable!());
    let server = tokio::spawn(async move { axum::serve(listener, app).await });

    let first_socket = connect_device(address, &first.token, &first.device_id, "1.0.0").await;
    let second_socket = connect_device(address, &second.token, &second.device_id, "1.0.0").await;
    assert!(first_socket.is_some());
    assert!(second_socket.is_some());
    let mut first_socket = first_socket.unwrap_or_else(|| unreachable!());
    let mut second_socket = second_socket.unwrap_or_else(|| unreachable!());
    for (socket, device_id) in [
        (&mut first_socket, &first.device_id),
        (&mut second_socket, &second.device_id),
    ] {
        let handshake = WsClientMessage::Handshake(Handshake {
            protocol_version: lyo_sync_proto::PROTOCOL_VERSION,
            client_version: String::from("1.0.0"),
            device_id: device_id.clone(),
        });
        let text = serde_json::to_string(&handshake);
        assert!(text.is_ok());
        let sent = socket
            .send(Message::Text(text.unwrap_or_default().into()))
            .await;
        assert!(sent.is_ok());
        assert!(
            matches!(next_ws_message(socket).await, Some(WsServerMessage::HandshakeAck(ack)) if !ack.read_only)
        );
    }

    let push = WsClientMessage::Push(PushRequest {
        batch: SyncBatch {
            batch_id: String::from("ws-batch"),
            device_id: first.device_id.clone(),
            entries: vec![SyncEntry {
                doc_id: String::from("doc-1"),
                schema_version: 1,
                update_bytes: vec![1, 2, 3],
            }],
            blob_refs: Vec::new(),
        },
    });
    let text = serde_json::to_string(&push);
    assert!(text.is_ok());
    assert!(first_socket
        .send(Message::Text(text.unwrap_or_default().into()))
        .await
        .is_ok());
    assert!(matches!(
        next_ws_message(&mut first_socket).await,
        Some(WsServerMessage::PushAck(_))
    ));
    assert!(
        matches!(next_ws_message(&mut second_socket).await, Some(WsServerMessage::Batch(event)) if event.batch.batch_id == "ws-batch")
    );

    let old_code = db.issue_pairing_code().map(|value| value.pairing_code);
    assert!(old_code.is_ok());
    let old = db.pair(PairRequest {
        pairing_code: old_code.unwrap_or_default(),
        device_name: String::from("old"),
        client_version: String::from("0.1.0"),
    });
    assert!(old.is_ok());
    let old = old.unwrap_or_else(|_| unreachable!());
    let old_socket = connect_device(address, &old.token, &old.device_id, "0.1.0").await;
    assert!(old_socket.is_some());
    let mut old_socket = old_socket.unwrap_or_else(|| unreachable!());
    let old_handshake = WsClientMessage::Handshake(Handshake {
        protocol_version: lyo_sync_proto::PROTOCOL_VERSION,
        client_version: String::from("0.1.0"),
        device_id: old.device_id.clone(),
    });
    let old_text = serde_json::to_string(&old_handshake);
    assert!(old_text.is_ok());
    assert!(old_socket
        .send(Message::Text(old_text.unwrap_or_default().into()))
        .await
        .is_ok());
    assert!(
        matches!(next_ws_message(&mut old_socket).await, Some(WsServerMessage::HandshakeAck(ack)) if ack.read_only)
    );
    assert!(old_socket
        .send(Message::Text(
            serde_json::to_string(&WsClientMessage::Pull {
                after_seq: 0,
                limit: 1
            })
            .unwrap_or_default()
            .into()
        ))
        .await
        .is_ok());
    assert!(matches!(
        next_ws_message(&mut old_socket).await,
        Some(WsServerMessage::PullResult(_))
    ));
    assert!(old_socket
        .send(Message::Text(
            serde_json::to_string(&push).unwrap_or_default().into()
        ))
        .await
        .is_ok());
    assert!(
        matches!(next_ws_message(&mut old_socket).await, Some(WsServerMessage::Error { code, .. }) if code == "upgrade_required")
    );

    assert!(db.revoke_device(&first.device_id).is_ok());
    assert!(first_socket
        .send(Message::Text(
            serde_json::to_string(&WsClientMessage::Pull {
                after_seq: 0,
                limit: 1
            })
            .unwrap_or_default()
            .into()
        ))
        .await
        .is_ok());
    let mut saw_unauthorized = false;
    for _ in 0..3 {
        if let Some(message) = next_ws_message(&mut first_socket).await {
            if matches!(message, WsServerMessage::Error { code, .. } if code == "unauthorized") {
                saw_unauthorized = true;
                break;
            }
        }
    }
    assert!(saw_unauthorized);
    assert!(next_ws_message(&mut first_socket).await.is_none());

    server.abort();
    let _ = server.await;
    let _ = fs::remove_dir_all(path);
}
