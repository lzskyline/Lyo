use argon2::{
    password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use axum::{
    body::Body,
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, Query, State,
    },
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use clap::{Args, Parser, Subcommand};
use futures_util::{SinkExt, StreamExt};
use loro::{ExportMode, LoroDoc};
use lyo_core::blobs::BlobStore;
use lyo_core::sync::{KoofrWebDavTransport, SyncTransport, WebDavClient};
use lyo_core::VaultStorage;
use lyo_sync_proto::{
    is_client_version_allowed, HandshakeAck, HealthStatus, PairRequest, PairResponse, PullResponse,
    PushRequest, PushResponse, SequencedBatch, SyncBatch, SyncEntry, UpdateManifest,
    WsClientMessage, WsServerMessage, PROTOCOL_VERSION,
};
use rand::{rngs::OsRng, RngCore};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::Write,
    net::SocketAddr,
    path::{Path as FsPath, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::broadcast;
use ulid::Ulid;

const DEFAULT_DATA_DIR: &str = "./data";
const DEFAULT_MIN_CLIENT_VERSION: &str = "0.1.0";
const DEFAULT_PAIRING_TTL_MS: i64 = 15 * 60 * 1000;
const DEFAULT_PULL_LIMIT: u32 = 100;
const MAX_PULL_LIMIT: u32 = 500;

#[derive(Debug, thiserror::Error)]
pub enum ServerError {
    #[error("{0}")]
    Message(String),
    #[error("database operation failed")]
    Database(#[from] rusqlite::Error),
    #[error("I/O operation failed")]
    Io(#[from] std::io::Error),
    #[error("serialization failed")]
    Serialization(#[from] serde_json::Error),
    #[error("authentication failed")]
    Authentication,
    #[error("pairing code is invalid or expired")]
    InvalidPairing,
    #[error("client version is below the server minimum")]
    UpgradeRequired,
}

impl ServerError {
    fn status(&self) -> StatusCode {
        match self {
            Self::Authentication => StatusCode::UNAUTHORIZED,
            Self::InvalidPairing => StatusCode::UNAUTHORIZED,
            Self::UpgradeRequired => StatusCode::UPGRADE_REQUIRED,
            Self::Database(_) | Self::Io(_) | Self::Serialization(_) => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
            Self::Message(message) if message.contains("not found") => StatusCode::NOT_FOUND,
            Self::Message(message) if message.contains("already exists") => StatusCode::CONFLICT,
            Self::Message(message) if message.contains("missing blob") => StatusCode::CONFLICT,
            Self::Message(_) => StatusCode::BAD_REQUEST,
        }
    }
}

#[derive(Debug, Serialize)]
struct ErrorBody {
    error: String,
}

impl IntoResponse for ServerError {
    fn into_response(self) -> Response {
        let status = self.status();
        (
            status,
            Json(ErrorBody {
                error: self.to_string(),
            }),
        )
            .into_response()
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct DeviceSummary {
    pub device_id: String,
    pub name: String,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub revoked_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct IssuedPairingCode {
    pub pairing_code: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone)]
struct AuthenticatedDevice {
    device_id: String,
}

#[derive(Debug)]
pub struct Database {
    connection: Mutex<Connection>,
    data_dir: PathBuf,
}

impl Database {
    pub fn open(data_dir: &FsPath) -> Result<Arc<Self>, ServerError> {
        fs::create_dir_all(data_dir)?;
        let path = data_dir.join("server.db");
        let connection = Connection::open(path)?;
        connection.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=FULL;
             PRAGMA foreign_keys=ON;
             PRAGMA busy_timeout=5000;
             CREATE TABLE IF NOT EXISTS accounts (
               id INTEGER PRIMARY KEY CHECK (id = 1),
               username TEXT NOT NULL UNIQUE,
               workspace_id TEXT NOT NULL UNIQUE,
               created_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS pairing_codes (
               code_id TEXT PRIMARY KEY,
               code_hash TEXT NOT NULL,
               expires_at INTEGER NOT NULL,
               used_at INTEGER
             );
             CREATE TABLE IF NOT EXISTS devices (
               device_id TEXT PRIMARY KEY,
               name TEXT NOT NULL,
               token_hash TEXT NOT NULL,
               created_at INTEGER NOT NULL,
               last_seen_at INTEGER,
               revoked_at INTEGER
             );
             CREATE TABLE IF NOT EXISTS updates (
               seq INTEGER PRIMARY KEY AUTOINCREMENT,
               batch_id TEXT NOT NULL UNIQUE,
               device_id TEXT NOT NULL,
               payload BLOB NOT NULL,
               created_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS blobs (
               sha256 TEXT PRIMARY KEY,
               size INTEGER NOT NULL,
               created_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS koofr_bridge_cursors (
               peer TEXT PRIMARY KEY,
               cursor TEXT NOT NULL
             );
             CREATE TRIGGER IF NOT EXISTS updates_no_update
               BEFORE UPDATE ON updates
               BEGIN SELECT RAISE(ABORT, 'updates are immutable'); END;
             CREATE TRIGGER IF NOT EXISTS updates_no_delete
               BEFORE DELETE ON updates
               BEGIN SELECT RAISE(ABORT, 'updates are immutable'); END;",
        )?;
        Ok(Arc::new(Self {
            connection: Mutex::new(connection),
            data_dir: data_dir.to_path_buf(),
        }))
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, ServerError> {
        self.connection
            .lock()
            .map_err(|_| ServerError::Message(String::from("database lock poisoned")))
    }

    pub fn data_dir(&self) -> &FsPath {
        &self.data_dir
    }

    pub fn register_account(&self, username: &str) -> Result<IssuedPairingCode, ServerError> {
        let username = username.trim();
        if username.is_empty() {
            return Err(ServerError::Message(String::from(
                "username must not be empty",
            )));
        }
        let code_id = Ulid::new().to_string();
        let secret = random_secret();
        let pairing_code = format!("{code_id}.{secret}");
        let code_hash = hash_secret(&secret)?;
        let workspace_id = Ulid::new().to_string();
        let now = now_ms();
        let expires_at = now.saturating_add(DEFAULT_PAIRING_TTL_MS);
        let mut connection = self.lock()?;
        let tx = connection.transaction()?;
        let existing = tx
            .query_row("SELECT 1 FROM accounts LIMIT 1", [], |row| {
                row.get::<_, i64>(0)
            })
            .optional()?;
        if existing.is_some() {
            return Err(ServerError::Message(String::from("account already exists")));
        }
        tx.execute(
            "INSERT INTO accounts(id,username,workspace_id,created_at) VALUES(1,?1,?2,?3)",
            params![username, workspace_id, now],
        )?;
        tx.execute(
            "INSERT INTO pairing_codes(code_id,code_hash,expires_at) VALUES(?1,?2,?3)",
            params![code_id, code_hash, expires_at],
        )?;
        tx.commit()?;
        Ok(IssuedPairingCode {
            pairing_code,
            expires_at,
        })
    }

    pub fn issue_pairing_code(&self) -> Result<IssuedPairingCode, ServerError> {
        let code_id = Ulid::new().to_string();
        let secret = random_secret();
        let pairing_code = format!("{code_id}.{secret}");
        let code_hash = hash_secret(&secret)?;
        let now = now_ms();
        let expires_at = now.saturating_add(DEFAULT_PAIRING_TTL_MS);
        let mut connection = self.lock()?;
        let tx = connection.transaction()?;
        let account = tx
            .query_row("SELECT 1 FROM accounts LIMIT 1", [], |row| {
                row.get::<_, i64>(0)
            })
            .optional()?;
        if account.is_none() {
            return Err(ServerError::Message(String::from(
                "account is not registered",
            )));
        }
        tx.execute(
            "INSERT INTO pairing_codes(code_id,code_hash,expires_at) VALUES(?1,?2,?3)",
            params![code_id, code_hash, expires_at],
        )?;
        tx.commit()?;
        Ok(IssuedPairingCode {
            pairing_code,
            expires_at,
        })
    }

    pub fn pair(&self, request: PairRequest) -> Result<PairResponse, ServerError> {
        let (code_id, secret) = request
            .pairing_code
            .split_once('.')
            .ok_or(ServerError::InvalidPairing)?;
        if code_id.is_empty() || secret.is_empty() {
            return Err(ServerError::InvalidPairing);
        }
        let now = now_ms();
        let mut connection = self.lock()?;
        let tx = connection.transaction()?;
        let record = tx
            .query_row(
                "SELECT code_hash,expires_at,used_at FROM pairing_codes WHERE code_id=?1",
                params![code_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                    ))
                },
            )
            .optional()?
            .ok_or(ServerError::InvalidPairing)?;
        if record.1 <= now || record.2.is_some() || !verify_secret(secret, &record.0) {
            return Err(ServerError::InvalidPairing);
        }
        let account = tx
            .query_row("SELECT workspace_id FROM accounts WHERE id=1", [], |row| {
                row.get::<_, String>(0)
            })
            .optional()?
            .ok_or_else(|| ServerError::Message(String::from("account is not registered")))?;
        let device_id = Ulid::new().to_string();
        let token_secret = random_secret();
        let token_hash = hash_secret(&token_secret)?;
        tx.execute(
            "UPDATE pairing_codes SET used_at=?1 WHERE code_id=?2 AND used_at IS NULL",
            params![now, code_id],
        )?;
        if tx.changes() != 1 {
            return Err(ServerError::InvalidPairing);
        }
        tx.execute(
            "INSERT INTO devices(device_id,name,token_hash,created_at) VALUES(?1,?2,?3,?4)",
            params![device_id, request.device_name.trim(), token_hash, now],
        )?;
        tx.commit()?;
        Ok(PairResponse {
            workspace_id: account,
            device_id: device_id.clone(),
            token: format!("{device_id}.{token_secret}"),
            min_client_version: String::new(),
        })
    }

    fn authenticate(&self, token: &str) -> Result<AuthenticatedDevice, ServerError> {
        let (device_id, secret) = token.split_once('.').ok_or(ServerError::Authentication)?;
        if device_id.is_empty() || secret.is_empty() {
            return Err(ServerError::Authentication);
        }
        let record = {
            let connection = self.lock()?;
            connection
                .query_row(
                    "SELECT token_hash,revoked_at FROM devices WHERE device_id=?1",
                    params![device_id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<i64>>(1)?)),
                )
                .optional()?
        }
        .ok_or(ServerError::Authentication)?;
        if record.1.is_some() || !verify_secret(secret, &record.0) {
            return Err(ServerError::Authentication);
        }
        let mut connection = self.lock()?;
        let tx = connection.transaction()?;
        tx.execute(
            "UPDATE devices SET last_seen_at=?1 WHERE device_id=?2 AND revoked_at IS NULL",
            params![now_ms(), device_id],
        )?;
        tx.commit()?;
        Ok(AuthenticatedDevice {
            device_id: String::from(device_id),
        })
    }

    pub fn list_devices(&self) -> Result<Vec<DeviceSummary>, ServerError> {
        let connection = self.lock()?;
        let mut statement = connection.prepare(
            "SELECT device_id,name,created_at,last_seen_at,revoked_at FROM devices ORDER BY created_at,device_id",
        )?;
        let rows = statement.query_map([], |row| {
            Ok(DeviceSummary {
                device_id: row.get(0)?,
                name: row.get(1)?,
                created_at: row.get(2)?,
                last_seen_at: row.get(3)?,
                revoked_at: row.get(4)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(ServerError::Database)
    }

    pub fn revoke_device(&self, device_id: &str) -> Result<(), ServerError> {
        let mut connection = self.lock()?;
        let tx = connection.transaction()?;
        let changed = tx.execute(
            "UPDATE devices SET revoked_at=?1 WHERE device_id=?2 AND revoked_at IS NULL",
            params![now_ms(), device_id],
        )?;
        if changed == 0 {
            return Err(ServerError::Message(String::from(
                "device not found or already revoked",
            )));
        }
        tx.commit()?;
        Ok(())
    }

    pub fn is_device_active(&self, device_id: &str) -> Result<bool, ServerError> {
        let connection = self.lock()?;
        connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM devices WHERE device_id=?1 AND revoked_at IS NULL)",
                params![device_id],
                |row| row.get(0),
            )
            .map_err(ServerError::Database)
    }

    pub fn latest_seq(&self) -> Result<i64, ServerError> {
        let connection = self.lock()?;
        connection
            .query_row("SELECT COALESCE(MAX(seq),0) FROM updates", [], |row| {
                row.get(0)
            })
            .map_err(ServerError::Database)
    }

    pub fn workspace_id(&self) -> Result<Option<String>, ServerError> {
        let connection = self.lock()?;
        connection
            .query_row("SELECT workspace_id FROM accounts WHERE id=1", [], |row| {
                row.get(0)
            })
            .optional()
            .map_err(ServerError::Database)
    }

    pub fn device_count(&self) -> Result<i64, ServerError> {
        let connection = self.lock()?;
        connection
            .query_row(
                "SELECT COUNT(*) FROM devices WHERE revoked_at IS NULL",
                [],
                |row| row.get(0),
            )
            .map_err(ServerError::Database)
    }

    pub fn integrity(&self) -> Result<String, ServerError> {
        let connection = self.lock()?;
        connection
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .map_err(ServerError::Database)
    }

    pub fn verify_blobs(&self) -> Result<(), ServerError> {
        let connection = self.lock()?;
        let mut statement = connection.prepare("SELECT sha256,size FROM blobs ORDER BY sha256")?;
        let rows = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?;
        for row in rows {
            let (sha256, expected_size) = row?;
            if !valid_sha256(&sha256) {
                return Err(ServerError::Message(String::from(
                    "blob manifest contains invalid hash",
                )));
            }
            let path = blob_path(&self.data_dir, &sha256);
            let metadata = fs::metadata(&path).map_err(|_| {
                ServerError::Message(String::from("blob verification failed: missing blob"))
            })?;
            let actual_size = i64::try_from(metadata.len()).map_err(|_| {
                ServerError::Message(String::from("blob verification failed: size overflow"))
            })?;
            if actual_size != expected_size {
                return Err(ServerError::Message(String::from(
                    "blob verification failed: size mismatch",
                )));
            }
            let bytes = fs::read(&path)?;
            if hex_sha256(&bytes) != sha256 {
                return Err(ServerError::Message(String::from(
                    "blob verification failed: checksum mismatch",
                )));
            }
        }
        Ok(())
    }

    pub fn snapshot(&self, output: &FsPath) -> Result<(), ServerError> {
        if output.as_os_str().is_empty() {
            return Err(ServerError::Message(String::from(
                "snapshot output is required",
            )));
        }
        if let Some(parent) = output.parent() {
            fs::create_dir_all(parent)?;
        }
        let temporary = output.with_extension(format!("tmp-{}", Ulid::new()));
        let temporary_sql = temporary.to_string_lossy().replace('\'', "''");
        let result = (|| {
            let connection = self.lock()?;
            connection.execute_batch(&format!("VACUUM INTO '{temporary_sql}'"))?;
            drop(connection);
            let snapshot = Connection::open(&temporary)?;
            let integrity: String =
                snapshot.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
            if !integrity.eq_ignore_ascii_case("ok") {
                return Err(ServerError::Message(String::from(
                    "snapshot integrity check failed",
                )));
            }
            drop(snapshot);
            fs::rename(&temporary, output)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        result
    }

    pub fn push(&self, request: &PushRequest) -> Result<PushResponse, ServerError> {
        validate_sync_batch(&request.batch)?;
        let payload = serde_json::to_vec(&request.batch)?;
        let now = now_ms();
        let mut connection = self.lock()?;
        let tx = connection.transaction()?;
        let existing = tx
            .query_row(
                "SELECT seq,payload FROM updates WHERE batch_id=?1",
                params![request.batch.batch_id],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Vec<u8>>(1)?)),
            )
            .optional()?;
        if let Some((seq, existing_payload)) = existing {
            if existing_payload != payload
                && serde_json::from_slice::<SyncBatch>(&existing_payload)? != request.batch
            {
                return Err(ServerError::Message(String::from(
                    "batch_id already exists with different payload",
                )));
            }
            return Ok(PushResponse {
                seq,
                batch_id: request.batch.batch_id.clone(),
                deduplicated: true,
            });
        }
        tx.execute(
            "INSERT INTO updates(batch_id,device_id,payload,created_at) VALUES(?1,?2,?3,?4)",
            params![
                request.batch.batch_id,
                request.batch.device_id,
                payload,
                now
            ],
        )?;
        let seq = tx.last_insert_rowid();
        tx.commit()?;
        Ok(PushResponse {
            seq,
            batch_id: request.batch.batch_id.clone(),
            deduplicated: false,
        })
    }

    pub fn pull(&self, after_seq: i64, limit: u32) -> Result<PullResponse, ServerError> {
        let requested = limit.clamp(1, MAX_PULL_LIMIT);
        let connection = self.lock()?;
        let mut statement = connection.prepare(
            "SELECT seq,created_at,payload FROM updates WHERE seq>?1 ORDER BY seq ASC LIMIT ?2",
        )?;
        let rows = statement.query_map(params![after_seq, i64::from(requested) + 1], |row| {
            let payload: Vec<u8> = row.get(2)?;
            let batch = serde_json::from_slice::<SyncBatch>(&payload).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    2,
                    rusqlite::types::Type::Blob,
                    Box::new(error),
                )
            })?;
            Ok(SequencedBatch {
                seq: row.get(0)?,
                created_at: row.get(1)?,
                batch,
            })
        })?;
        let mut events = rows
            .collect::<Result<Vec<_>, _>>()
            .map_err(ServerError::Database)?;
        let has_more = events.len() > requested as usize;
        if has_more {
            events.truncate(requested as usize);
        }
        let latest_seq =
            connection.query_row("SELECT COALESCE(MAX(seq),0) FROM updates", [], |row| {
                row.get(0)
            })?;
        Ok(PullResponse {
            events,
            latest_seq,
            has_more,
        })
    }

    pub fn all_batches(&self) -> Result<Vec<SequencedBatch>, ServerError> {
        let connection = self.lock()?;
        let mut statement =
            connection.prepare("SELECT seq,created_at,payload FROM updates ORDER BY seq ASC")?;
        let rows = statement.query_map([], |row| {
            let payload: Vec<u8> = row.get(2)?;
            let batch = serde_json::from_slice::<SyncBatch>(&payload).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    2,
                    rusqlite::types::Type::Blob,
                    Box::new(error),
                )
            })?;
            Ok(SequencedBatch {
                seq: row.get(0)?,
                created_at: row.get(1)?,
                batch,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(ServerError::Database)
    }

    pub fn blob_exists(&self, sha256: &str) -> bool {
        valid_sha256(sha256) && blob_path(&self.data_dir, sha256).is_file()
    }

    pub fn record_blob(&self, sha256: &str, size: i64) -> Result<(), ServerError> {
        let mut connection = self.lock()?;
        let tx = connection.transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO blobs(sha256,size,created_at) VALUES(?1,?2,?3)",
            params![sha256, size, now_ms()],
        )?;
        tx.commit()?;
        Ok(())
    }
}

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Database>,
    pub min_client_version: String,
    pub manifest: UpdateManifest,
    pub broadcasts: broadcast::Sender<SequencedBatch>,
}

impl AppState {
    pub fn new(db: Arc<Database>, min_client_version: String, manifest: UpdateManifest) -> Self {
        let (broadcasts, _) = broadcast::channel(128);
        Self {
            db,
            min_client_version,
            manifest,
            broadcasts,
        }
    }

    pub fn router(self) -> Router {
        Router::new()
            .route("/v1/health", get(health_handler))
            .route("/updates/latest.json", get(manifest_handler))
            .route("/v1/pair", post(pair_handler))
            .route("/v1/sync/push", post(push_handler))
            .route("/v1/sync/pull", get(pull_handler))
            .route("/v1/sync/ws", get(ws_handler))
            .route(
                "/v1/blobs/{sha256}",
                put(put_blob_handler).get(get_blob_handler),
            )
            .with_state(self)
    }
}

#[derive(Debug, Deserialize)]
struct PullQuery {
    after_seq: Option<i64>,
    limit: Option<u32>,
}

async fn health_handler(State(state): State<AppState>) -> Result<Json<HealthStatus>, ServerError> {
    let integrity = state.db.integrity()?;
    let ok = integrity.eq_ignore_ascii_case("ok");
    Ok(Json(HealthStatus {
        ok,
        workspace_id: state.db.workspace_id()?,
        latest_seq: state.db.latest_seq()?,
        device_count: state.db.device_count()?,
        min_client_version: state.min_client_version,
        db_integrity: integrity,
    }))
}

async fn manifest_handler(State(state): State<AppState>) -> Json<UpdateManifest> {
    Json(state.manifest)
}

async fn pair_handler(
    State(state): State<AppState>,
    Json(mut request): Json<PairRequest>,
) -> Result<Json<PairResponse>, ServerError> {
    request.device_name = request.device_name.trim().to_string();
    if request.device_name.is_empty() {
        return Err(ServerError::Message(String::from(
            "device name must not be empty",
        )));
    }
    let db = state.db.clone();
    let response = tokio::task::spawn_blocking(move || db.pair(request))
        .await
        .map_err(|_| ServerError::Message(String::from("pairing task failed")))??;
    Ok(Json(PairResponse {
        min_client_version: state.min_client_version,
        ..response
    }))
}

async fn authenticate_request(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthenticatedDevice, ServerError> {
    let value = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::to_owned)
        .ok_or(ServerError::Authentication)?;
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || db.authenticate(&value))
        .await
        .map_err(|_| ServerError::Message(String::from("authentication task failed")))?
}

fn client_version(headers: &HeaderMap) -> Result<String, ServerError> {
    let version = headers
        .get("x-lyo-client-version")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        .ok_or_else(|| {
            ServerError::Message(String::from("X-Lyo-Client-Version header is required"))
        })?;
    if !is_client_version_allowed(&version, "0.0.0") {
        return Err(ServerError::Message(String::from("invalid client version")));
    }
    Ok(version)
}

async fn push_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<PushRequest>,
) -> Result<Json<PushResponse>, ServerError> {
    let device = authenticate_request(&state, &headers).await?;
    let version = client_version(&headers)?;
    if !is_client_version_allowed(&version, &state.min_client_version) {
        return Err(ServerError::UpgradeRequired);
    }
    if request.batch.device_id != device.device_id {
        return Err(ServerError::Authentication);
    }
    validate_sync_batch(&request.batch)?;
    for reference in &request.batch.blob_refs {
        if !state.db.blob_exists(reference) {
            return Err(ServerError::Message(String::from("missing blob reference")));
        }
    }
    let db = state.db.clone();
    let response = tokio::task::spawn_blocking(move || db.push(&request))
        .await
        .map_err(|_| ServerError::Message(String::from("push task failed")))??;
    if !response.deduplicated {
        let seq = response.seq;
        let db = state.db.clone();
        if let Ok(Ok(events)) =
            tokio::task::spawn_blocking(move || db.pull(seq.saturating_sub(1), 1)).await
        {
            if let Some(event) = events.events.into_iter().next() {
                let _ = state.broadcasts.send(event);
            }
        }
    }
    Ok(Json(response))
}

async fn pull_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<PullQuery>,
) -> Result<Json<PullResponse>, ServerError> {
    let _device = authenticate_request(&state, &headers).await?;
    let _version = client_version(&headers)?;
    let db = state.db.clone();
    let after_seq = query.after_seq.unwrap_or_default();
    let limit = query.limit.unwrap_or(DEFAULT_PULL_LIMIT);
    let response = tokio::task::spawn_blocking(move || db.pull(after_seq, limit))
        .await
        .map_err(|_| ServerError::Message(String::from("pull task failed")))??;
    Ok(Json(response))
}

async fn put_blob_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(sha256): Path<String>,
    body: Body,
) -> Result<StatusCode, ServerError> {
    let _device = authenticate_request(&state, &headers).await?;
    let version = client_version(&headers)?;
    if !is_client_version_allowed(&version, &state.min_client_version) {
        return Err(ServerError::UpgradeRequired);
    }
    if !valid_sha256(&sha256) {
        return Err(ServerError::Message(String::from(
            "sha256 must be 64 lowercase hex characters",
        )));
    }
    let bytes = axum::body::to_bytes(body, 64 * 1024 * 1024)
        .await
        .map_err(|error| {
            ServerError::Message(format!("request body too large or unreadable: {error}"))
        })?;
    let actual = hex_sha256(&bytes);
    if actual != sha256 {
        return Err(ServerError::Message(String::from("blob hash mismatch")));
    }
    let path = blob_path(state.db.data_dir(), &sha256);
    let size = i64::try_from(bytes.len())
        .map_err(|_| ServerError::Message(String::from("blob is too large")))?;
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        write_blob_atomic(&path, &bytes)?;
        db.record_blob(&sha256, size)
    })
    .await
    .map_err(|_| ServerError::Message(String::from("blob write task failed")))??;
    Ok(StatusCode::OK)
}

async fn get_blob_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(sha256): Path<String>,
) -> Result<Response, ServerError> {
    let _device = authenticate_request(&state, &headers).await?;
    let _version = client_version(&headers)?;
    if !valid_sha256(&sha256) {
        return Err(ServerError::Message(String::from(
            "sha256 must be 64 lowercase hex characters",
        )));
    }
    let bytes = fs::read(blob_path(state.db.data_dir(), &sha256)).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            ServerError::Message(String::from("blob not found"))
        } else {
            ServerError::Io(error)
        }
    })?;
    Ok(([(header::CONTENT_TYPE, "application/octet-stream")], bytes).into_response())
}

async fn ws_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response, ServerError> {
    let device = authenticate_request(&state, &headers).await?;
    let version = client_version(&headers)?;
    let read_only = !is_client_version_allowed(&version, &state.min_client_version);
    let receiver = state.broadcasts.subscribe();
    Ok(upgrade
        .on_upgrade(move |socket| ws_session(socket, state, device, version, read_only, receiver))
        .into_response())
}

async fn ws_device_active(state: &AppState, device_id: &str) -> bool {
    let db = state.db.clone();
    let device_id = String::from(device_id);
    match tokio::task::spawn_blocking(move || db.is_device_active(&device_id)).await {
        Ok(Ok(active)) => active,
        _ => false,
    }
}

async fn ws_close_unauthorized(socket: &mut WebSocket) {
    let _ = send_ws(
        socket,
        &WsServerMessage::Error {
            code: String::from("unauthorized"),
            message: String::from("device has been revoked"),
        },
    )
    .await;
    let _ = socket.close().await;
}

async fn ws_session(
    mut socket: WebSocket,
    state: AppState,
    device: AuthenticatedDevice,
    version: String,
    read_only: bool,
    mut receiver: broadcast::Receiver<SequencedBatch>,
) {
    let db = state.db.clone();
    let latest_seq = match tokio::task::spawn_blocking(move || db.latest_seq()).await {
        Ok(Ok(value)) => value,
        _ => 0,
    };
    let handshake = HandshakeAck {
        protocol_version: PROTOCOL_VERSION,
        min_client_version: state.min_client_version.clone(),
        latest_seq,
        server_time_ms: now_ms(),
        read_only,
    };
    let mut handshaken = false;
    loop {
        tokio::select! {
            incoming = socket.next() => {
                let Some(Ok(message)) = incoming else { break };
                let Message::Text(text) = message else {
                    if matches!(message, Message::Close(_)) { break; }
                    continue;
                };
                let parsed = serde_json::from_str::<WsClientMessage>(&text);
                let Ok(command) = parsed else {
                    if send_ws(&mut socket, &WsServerMessage::Error { code: String::from("invalid_message"), message: String::from("invalid protocol message") }).await.is_err() { break; }
                    continue;
                };
                match command {
                    WsClientMessage::Handshake(request) => {
                        if request.protocol_version != PROTOCOL_VERSION || request.device_id != device.device_id || request.client_version != version {
                            let _ = send_ws(&mut socket, &WsServerMessage::Error { code: String::from("handshake_rejected"), message: String::from("handshake identity or protocol mismatch") }).await;
                            break;
                        }
                        handshaken = true;
                        if send_ws(&mut socket, &WsServerMessage::HandshakeAck(handshake.clone())).await.is_err() { break; }
                    }
                    WsClientMessage::Ping if handshaken => {
                        if send_ws(&mut socket, &WsServerMessage::Pong).await.is_err() { break; }
                    }
                    WsClientMessage::Pull { after_seq, limit } if handshaken => {
                        if !ws_device_active(&state, &device.device_id).await {
                            ws_close_unauthorized(&mut socket).await;
                            break;
                        }
                        let db = state.db.clone();
                        match tokio::task::spawn_blocking(move || db.pull(after_seq, limit)).await {
                            Ok(Ok(result)) => {
                                if send_ws(&mut socket, &WsServerMessage::PullResult(result)).await.is_err() { break; }
                            }
                            Ok(Err(_)) | Err(_) => {
                                let _ = send_ws(&mut socket, &WsServerMessage::Error { code: String::from("pull_failed"), message: String::from("pull failed") }).await;
                            }
                        }
                    }
                    WsClientMessage::Push(request) if handshaken => {
                        if !ws_device_active(&state, &device.device_id).await {
                            ws_close_unauthorized(&mut socket).await;
                            break;
                        }
                        if read_only {
                            let _ = send_ws(&mut socket, &WsServerMessage::Error { code: String::from("upgrade_required"), message: String::from("client is read-only until upgraded") }).await;
                            continue;
                        }
                        if request.batch.device_id != device.device_id {
                            let _ = send_ws(&mut socket, &WsServerMessage::Error { code: String::from("unauthorized"), message: String::from("device mismatch") }).await;
                            continue;
                        }
                        if let Err(error) = validate_sync_batch(&request.batch) {
                            let code = if error.to_string().contains("blob reference") {
                                "invalid_blob_ref"
                            } else {
                                "invalid_batch"
                            };
                            let _ = send_ws(&mut socket, &WsServerMessage::Error { code: String::from(code), message: error.to_string() }).await;
                            continue;
                        }
                        if request.batch.blob_refs.iter().any(|reference| !state.db.blob_exists(reference)) {
                            let _ = send_ws(&mut socket, &WsServerMessage::Error { code: String::from("missing_blob"), message: String::from("upload referenced blobs first") }).await;
                            continue;
                        }
                        let db = state.db.clone();
                        match tokio::task::spawn_blocking(move || db.push(&request)).await {
                            Ok(Ok(response)) => {
                                let _ = send_ws(&mut socket, &WsServerMessage::PushAck(response.clone())).await;
                                if !response.deduplicated {
                                    let db = state.db.clone();
                                    if let Ok(Ok(events)) = tokio::task::spawn_blocking(move || db.pull(response.seq.saturating_sub(1), 1)).await {
                                        if let Some(event) = events.events.into_iter().next() { let _ = state.broadcasts.send(event); }
                                    }
                                }
                            }
                            Ok(Err(_)) | Err(_) => {
                                let _ = send_ws(&mut socket, &WsServerMessage::Error { code: String::from("push_failed"), message: String::from("push failed") }).await;
                            }
                        }
                    }
                    WsClientMessage::Ack { .. } => {}
                    _ => {
                        let _ = send_ws(&mut socket, &WsServerMessage::Error { code: String::from("handshake_required"), message: String::from("complete handshake first") }).await;
                    }
                }
            }
            received = receiver.recv(), if handshaken => {
                if !ws_device_active(&state, &device.device_id).await {
                    ws_close_unauthorized(&mut socket).await;
                    break;
                }
                if let Ok(event) = received {
                    if send_ws(&mut socket, &WsServerMessage::Batch(event)).await.is_err() { break; }
                }
            }
        }
    }
}

async fn send_ws(socket: &mut WebSocket, message: &WsServerMessage) -> Result<(), ()> {
    let payload = serde_json::to_string(message).map_err(|_| ())?;
    socket
        .send(Message::Text(payload.into()))
        .await
        .map_err(|_| ())
}

fn random_secret() -> String {
    let mut bytes = [0_u8; 32];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn valid_sync_id(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed == value
        && !value
            .bytes()
            .any(|byte| byte == 0 || byte == b'/' || byte == b'\\' || byte.is_ascii_control())
}

fn validate_sync_batch(batch: &SyncBatch) -> Result<(), ServerError> {
    if !valid_sync_id(&batch.batch_id) {
        return Err(ServerError::Message(String::from(
            "batch_id must not be empty or invalid",
        )));
    }
    for entry in &batch.entries {
        if !valid_sync_id(&entry.doc_id) {
            return Err(ServerError::Message(String::from(
                "doc_id must not be empty or invalid",
            )));
        }
    }
    for reference in &batch.blob_refs {
        if !valid_sha256(reference) {
            return Err(ServerError::Message(String::from(
                "blob reference must be a 64-character lowercase SHA-256",
            )));
        }
    }
    Ok(())
}

fn hash_secret(secret: &str) -> Result<String, ServerError> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(secret.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|_| ServerError::Message(String::from("unable to hash secret")))
}

fn verify_secret(secret: &str, hash: &str) -> bool {
    let parsed = match PasswordHash::new(hash) {
        Ok(value) => value,
        Err(_) => return false,
    };
    Argon2::default()
        .verify_password(secret.as_bytes(), &parsed)
        .is_ok()
}

fn now_ms() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).unwrap_or(i64::MAX),
        Err(_) => 0,
    }
}

fn hex_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn blob_path(data_dir: &FsPath, sha256: &str) -> PathBuf {
    let prefix = sha256.get(..2).map_or("xx", |value| value);
    data_dir.join("blobs").join(prefix).join(sha256)
}

fn write_blob_atomic(path: &FsPath, bytes: &[u8]) -> Result<(), ServerError> {
    if path.is_file() {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let temporary = path.with_extension(format!("tmp-{}", Ulid::new()));
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        match fs::rename(&temporary, path) {
            Ok(()) => Ok(()),
            Err(_error) if path.is_file() => {
                let _ = fs::remove_file(&temporary);
                Ok(())
            }
            Err(error) => Err(ServerError::Io(error)),
        }
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn manifest_from_file(path: Option<&FsPath>) -> Result<UpdateManifest, ServerError> {
    let Some(path) = path else {
        return Ok(UpdateManifest {
            version: String::from("0.0.0"),
            url: String::new(),
            sha256: String::new(),
            signature: None,
            published_at: 0,
        });
    };
    let bytes = fs::read(path)?;
    serde_json::from_slice(&bytes).map_err(ServerError::Serialization)
}

pub async fn serve(
    data_dir: &FsPath,
    bind: SocketAddr,
    min_client_version: String,
    manifest_path: Option<&FsPath>,
) -> Result<(), ServerError> {
    let db = Database::open(data_dir)?;
    let manifest = manifest_from_file(manifest_path)?;
    let state = AppState::new(db, min_client_version, manifest);
    let listener = tokio::net::TcpListener::bind(bind)
        .await
        .map_err(ServerError::Io)?;
    let router = state.router();
    axum::serve(listener, router)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .map_err(|error| ServerError::Message(format!("server stopped: {error}")))
}

pub fn health(data_dir: &FsPath, min_client_version: String) -> Result<HealthStatus, ServerError> {
    health_with_verify_blobs(data_dir, min_client_version, false)
}

pub fn health_with_verify_blobs(
    data_dir: &FsPath,
    min_client_version: String,
    verify_blobs: bool,
) -> Result<HealthStatus, ServerError> {
    let db = Database::open(data_dir)?;
    let integrity = db.integrity()?;
    let blobs_ok = !verify_blobs || db.verify_blobs().is_ok();
    let db_integrity = if blobs_ok {
        integrity.clone()
    } else {
        String::from("blob verification failed")
    };
    Ok(HealthStatus {
        ok: integrity.eq_ignore_ascii_case("ok") && blobs_ok,
        workspace_id: db.workspace_id()?,
        latest_seq: db.latest_seq()?,
        device_count: db.device_count()?,
        min_client_version,
        db_integrity,
    })
}

pub fn backup_mirror(data_dir: &FsPath, output: &FsPath) -> Result<(), ServerError> {
    fs::create_dir_all(output)?;
    let db = Database::open(data_dir)?;
    let mut workspace_entries = Vec::new();
    let mut page_entries = Vec::new();
    let mut page_ids = HashSet::new();
    for event in db.all_batches()? {
        for (index, entry) in event.batch.entries.into_iter().enumerate() {
            let mirror_batch_id = format!("mirror-{}-{index}", event.seq);
            if entry.doc_id == "workspace" {
                workspace_entries.push((event.seq, mirror_batch_id, entry.update_bytes));
            } else {
                page_ids.insert(entry.doc_id.clone());
                page_entries.push((event.seq, mirror_batch_id, entry.doc_id, entry.update_bytes));
            }
        }
    }
    workspace_entries.sort_by_key(|entry| entry.0);
    page_entries.sort_by_key(|entry| entry.0);
    let has_workspace_updates = !workspace_entries.is_empty();
    let mut vault = lyo_core::VaultStorage::open_in_memory()
        .map_err(|error| ServerError::Message(format!("opening mirror vault failed: {error}")))?;
    for (_, batch_id, update_bytes) in workspace_entries {
        vault
            .apply_document_update("workspace", &batch_id, &update_bytes, "vps")
            .map_err(|error| {
                ServerError::Message(format!("applying workspace mirror update failed: {error}"))
            })?;
    }
    if !has_workspace_updates && page_ids.len() == 1 {
        if let Some(doc_id) = page_ids.iter().next() {
            vault
                .create_page_with_id(None, doc_id, doc_id)
                .map_err(|error| {
                    ServerError::Message(format!("creating single-page mirror failed: {error}"))
                })?;
        }
    }
    for doc_id in &page_ids {
        vault.ensure_page_document(doc_id).map_err(|error| {
            ServerError::Message(format!("creating mirror page failed: {error}"))
        })?;
    }
    for (_, batch_id, doc_id, update_bytes) in page_entries {
        vault
            .apply_document_update(&doc_id, &batch_id, &update_bytes, "vps")
            .map_err(|error| {
                ServerError::Message(format!("applying page mirror update failed: {error}"))
            })?;
    }
    vault.rebuild_projections().map_err(|error| {
        ServerError::Message(format!("rebuilding mirror projections failed: {error}"))
    })?;
    vault
        .export_subtree_markdown(None, output, &data_dir.join("blobs"))
        .map_err(|error| ServerError::Message(format!("markdown mirror failed: {error}")))?;
    Ok(())
}

/// Seeds a disposable server database from real Markdown/Loro data for the
/// local disaster-recovery rehearsal. This remains a CLI-only operation and
/// never exposes document content in logs.
pub fn seed_recovery_fixture(
    data_dir: &FsPath,
    markdown_root: &FsPath,
    source_blobs_root: &FsPath,
) -> Result<(), ServerError> {
    let source = VaultStorage::open_in_memory()
        .map_err(|error| ServerError::Message(format!("fixture vault failed: {error}")))?;
    source
        .import_markdown_path(markdown_root, None, source_blobs_root)
        .map_err(|error| ServerError::Message(format!("fixture import failed: {error}")))?;
    let db = Database::open(data_dir)?;

    let workspace = source
        .load_document_state("workspace")
        .map_err(|error| ServerError::Message(format!("fixture workspace failed: {error}")))?;
    let workspace_doc = LoroDoc::from_snapshot(&workspace.snapshot).map_err(|error| {
        ServerError::Message(format!("fixture workspace decode failed: {error}"))
    })?;
    let workspace_update = workspace_doc
        .export(ExportMode::all_updates())
        .map_err(|error| {
            ServerError::Message(format!("fixture workspace export failed: {error}"))
        })?;
    db.push(&PushRequest {
        batch: SyncBatch {
            batch_id: String::from("fixture-workspace"),
            device_id: String::from("fixture-device"),
            entries: vec![SyncEntry {
                doc_id: String::from("workspace"),
                schema_version: 1,
                update_bytes: workspace_update,
            }],
            blob_refs: Vec::new(),
        },
    })?;

    for (index, page) in source
        .list_tree()
        .map_err(|error| ServerError::Message(format!("fixture page listing failed: {error}")))?
        .into_iter()
        .enumerate()
    {
        let state = source
            .load_document_state(&page.doc_id)
            .map_err(|error| ServerError::Message(format!("fixture page failed: {error}")))?;
        let document = LoroDoc::from_snapshot(&state.snapshot).map_err(|error| {
            ServerError::Message(format!("fixture page decode failed: {error}"))
        })?;
        let update = document
            .export(ExportMode::all_updates())
            .map_err(|error| {
                ServerError::Message(format!("fixture page export failed: {error}"))
            })?;
        db.push(&PushRequest {
            batch: SyncBatch {
                batch_id: format!("fixture-page-{index}"),
                device_id: String::from("fixture-device"),
                entries: vec![SyncEntry {
                    doc_id: page.doc_id,
                    schema_version: 1,
                    update_bytes: update,
                }],
                blob_refs: Vec::new(),
            },
        })?;
    }

    let blob_store = BlobStore::new(data_dir.join("blobs"));
    for blob in source
        .list_pending_blob_uploads("vps")
        .map_err(|error| ServerError::Message(format!("fixture blob listing failed: {error}")))?
    {
        let bytes = source
            .get_blob(source_blobs_root, &blob.sha256)
            .map_err(|error| ServerError::Message(format!("fixture blob read failed: {error}")))?;
        blob_store
            .write(&bytes, &blob.sha256)
            .map_err(|error| ServerError::Message(format!("fixture blob write failed: {error}")))?;
        db.record_blob(
            &blob.sha256,
            i64::try_from(bytes.len())
                .map_err(|_| ServerError::Message(String::from("fixture blob is too large")))?,
        )?;
    }
    Ok(())
}

/// Exchanges updates with the server-owned Koofr append log.
pub fn bridge_koofr<C: WebDavClient>(
    data_dir: &FsPath,
    transport: &mut KoofrWebDavTransport<C>,
) -> Result<usize, ServerError> {
    let db = Database::open(data_dir)?;
    let cursors = {
        let con = db.lock()?;
        let mut stmt = con.prepare("SELECT peer,cursor FROM koofr_bridge_cursors")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect::<Result<BTreeMap<String, String>, _>>()?
    };
    let bridge_error =
        |_: lyo_core::CoreError| ServerError::Message(String::from("Koofr bridge failed"));
    let incoming = transport.pull_batches(&cursors).map_err(bridge_error)?;
    for event in incoming.batches {
        for hash in &event.batch.blob_refs {
            let bytes = transport.get_blob(hash).map_err(bridge_error)?;
            write_blob_atomic(&blob_path(data_dir, hash), &bytes)?;
            let size = i64::try_from(bytes.len())
                .map_err(|_| ServerError::Message(String::from("blob is too large")))?;
            db.record_blob(hash, size)?;
        }
        db.push(&PushRequest { batch: event.batch })?;
    }
    {
        let mut con = db.lock()?;
        let tx = con.transaction()?;
        for (peer, cursor) in incoming.next_cursors {
            tx.execute(
                "INSERT INTO koofr_bridge_cursors(peer,cursor) VALUES(?1,?2)
                 ON CONFLICT(peer) DO UPDATE SET cursor=excluded.cursor
                 WHERE CAST(koofr_bridge_cursors.cursor AS INTEGER)<CAST(excluded.cursor AS INTEGER)",
                params![peer,cursor],
            )?;
        }
        tx.commit()?;
    }
    let cursor = cursors
        .get("server")
        .and_then(|cursor| cursor.parse().ok())
        .unwrap_or(0);
    let mut written = 0_usize;
    let mut latest = cursor;
    for event in db
        .all_batches()?
        .into_iter()
        .filter(|event| event.seq > cursor)
    {
        let mut batch = event.batch;
        for hash in &batch.blob_refs {
            let bytes = fs::read(blob_path(data_dir, hash))?;
            transport.put_blob(hash, &bytes).map_err(bridge_error)?;
        }
        batch.device_id = String::from("server");
        transport.push_batch(&batch).map_err(bridge_error)?;
        latest = event.seq;
        written = written.saturating_add(1);
    }
    if latest > cursor {
        let mut con = db.lock()?;
        let tx = con.transaction()?;
        tx.execute(
            "INSERT INTO koofr_bridge_cursors(peer,cursor) VALUES('server',?1)
             ON CONFLICT(peer) DO UPDATE SET cursor=excluded.cursor
             WHERE CAST(koofr_bridge_cursors.cursor AS INTEGER)<CAST(excluded.cursor AS INTEGER)",
            params![latest.to_string()],
        )?;
        tx.commit()?;
    }
    Ok(written)
}

#[derive(Debug, Parser)]
#[command(name = "lyo-sync-server", version)]
pub struct Cli {
    #[arg(long, env = "LYO_SERVER_DATA_DIR", default_value = DEFAULT_DATA_DIR)]
    pub data_dir: PathBuf,
    #[arg(long, env = "LYO_MIN_CLIENT_VERSION", default_value = DEFAULT_MIN_CLIENT_VERSION)]
    pub min_client_version: String,
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    Account {
        #[command(subcommand)]
        command: AccountCommand,
    },
    Device {
        #[command(subcommand)]
        command: DeviceCommand,
    },
    Serve(ServeArgs),
    BackupMirror {
        #[arg(long)]
        output: PathBuf,
    },
    Health {
        #[arg(long)]
        verify_blobs: bool,
    },
    Snapshot {
        #[arg(long)]
        output: PathBuf,
    },
    RecoveryFixture {
        #[arg(long)]
        markdown_root: PathBuf,
        #[arg(long)]
        source_blobs_root: PathBuf,
    },
}

#[derive(Debug, Subcommand)]
pub enum AccountCommand {
    Register {
        #[arg(long)]
        username: String,
    },
}

#[derive(Debug, Subcommand)]
pub enum DeviceCommand {
    Add { name: String },
    List,
    Revoke { device_id: String },
}

#[derive(Debug, Clone, Args)]
pub struct ServeArgs {
    #[arg(long, default_value = "0.0.0.0:8080")]
    pub bind: SocketAddr,
    #[arg(long)]
    pub updates_manifest: Option<PathBuf>,
}

pub async fn run_cli(cli: Cli) -> Result<(), ServerError> {
    match cli.command {
        Command::Account {
            command: AccountCommand::Register { username },
        } => {
            let db = Database::open(&cli.data_dir)?;
            let issued = db.register_account(&username)?;
            println!(
                "{}",
                serde_json::json!({"pairing_code": issued.pairing_code, "expires_at": issued.expires_at})
            );
            Ok(())
        }
        Command::Device {
            command: DeviceCommand::Add { name },
        } => {
            let db = Database::open(&cli.data_dir)?;
            let issued = db.issue_pairing_code()?;
            println!(
                "{}",
                serde_json::json!({"device_name": name, "pairing_code": issued.pairing_code, "expires_at": issued.expires_at})
            );
            Ok(())
        }
        Command::Device {
            command: DeviceCommand::List,
        } => {
            let db = Database::open(&cli.data_dir)?;
            println!("{}", serde_json::to_string(&db.list_devices()?)?);
            Ok(())
        }
        Command::Device {
            command: DeviceCommand::Revoke { device_id },
        } => {
            let db = Database::open(&cli.data_dir)?;
            db.revoke_device(&device_id)?;
            println!("{}", serde_json::json!({"revoked": device_id}));
            Ok(())
        }
        Command::Serve(args) => {
            serve(
                &cli.data_dir,
                args.bind,
                cli.min_client_version,
                args.updates_manifest.as_deref(),
            )
            .await
        }
        Command::BackupMirror { output } => backup_mirror(&cli.data_dir, &output),
        Command::Health { verify_blobs } => {
            let status =
                health_with_verify_blobs(&cli.data_dir, cli.min_client_version, verify_blobs)?;
            println!("{}", serde_json::to_string(&status)?);
            if status.ok {
                Ok(())
            } else {
                Err(ServerError::Message(String::from("health check failed")))
            }
        }
        Command::Snapshot { output } => {
            let db = Database::open(&cli.data_dir)?;
            db.snapshot(&output)
        }
        Command::RecoveryFixture {
            markdown_root,
            source_blobs_root,
        } => seed_recovery_fixture(&cli.data_dir, &markdown_root, &source_blobs_root),
    }
}
