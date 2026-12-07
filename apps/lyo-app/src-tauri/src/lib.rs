use std::env;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
#[cfg(not(target_os = "android"))]
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD, Engine};
use lyo_core::blobs::{
    copy_attachment_to_downloads, materialize_attachment, sanitize_attachment_name, BlobMeta,
};
use lyo_core::inbox::{
    SharedAttachmentInput, SharedCaptureResult as CoreCapture, SharedContentInput,
    MAX_ATTACHMENT_BYTES,
};
use lyo_core::{CoreError, VaultStorage};
use serde::{Deserialize, Serialize};
use specta::{specta, Type};
use tauri::{AppHandle, Manager, State};
use tauri_specta::{CollectedCommands, Commands};

mod sync_client;
mod webdav;

type CommandResult<T> = Result<T, String>;

struct AppPaths {
    snapshots: PathBuf,
    first_paint: PathBuf,
    blobs: PathBuf,
    pending_shares: PathBuf,
    sync_config: PathBuf,
}

struct AppState {
    vault: Mutex<VaultStorage>,
    paths: AppPaths,
}

impl AppState {
    fn open(root: PathBuf) -> CommandResult<Self> {
        let snapshots = root.join("snapshots");
        let cache = root.join("cache");
        for path in [&snapshots, &cache, &root.join("blobs")] {
            fs::create_dir_all(path).map_err(|_| "无法初始化资料库目录")?;
        }
        Ok(Self {
            vault: Mutex::new(VaultStorage::open(&root.join("lyo.db")).map_err(command_error)?),
            paths: AppPaths {
                snapshots,
                first_paint: cache.join("first-paint.json"),
                blobs: root.join("blobs"),
                pending_shares: root.join("pending-share"),
                sync_config: root.join("sync-config.json"),
            },
        })
    }

    fn with_vault<T>(
        &self,
        operation: impl FnOnce(&VaultStorage) -> lyo_core::Result<T>,
    ) -> CommandResult<T> {
        let vault = self.vault.lock().map_err(|_| "资料库暂不可用")?;
        operation(&vault).map_err(command_error)
    }
}

fn command_error(error: lyo_core::CoreError) -> String {
    error.to_string()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|time| i64::try_from(time.as_millis()).ok())
        .unwrap_or_default()
}

#[derive(Serialize, Type)]
struct HealthResponse {
    ok: bool,
}

#[derive(Serialize, Type)]
struct DocumentMeta {
    doc_id: String,
    title: String,
    icon: Option<String>,
    schema_version: u32,
    read_only: bool,
    plain_text: String,
}

#[derive(Deserialize, Serialize, Type)]
struct FirstPaintCache {
    doc_id: String,
    html: String,
}

#[derive(Deserialize, Type)]
struct KoofrCredentials {
    username: String,
    password: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
struct PersistedSyncConfig {
    vps_url: Option<String>,
    workspace_id: Option<String>,
    device_id: Option<String>,
    token: Option<String>,
    koofr_webdav_url: Option<String>,
    koofr_workspace_id: Option<String>,
    koofr_username: Option<String>,
    koofr_password: Option<String>,
}

#[derive(Debug, Clone, Serialize, Type)]
struct SyncConfigView {
    vps_url: Option<String>,
    workspace_id: Option<String>,
    paired_device_id: Option<String>,
    vps_paired: bool,
    koofr_configured: bool,
    koofr_username: Option<String>,
    koofr_webdav_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Type)]
struct SyncRunSummary {
    vps_healthy: bool,
    koofr_healthy: bool,
    pushed: u32,
    pulled: u32,
    read_only: bool,
    detail: String,
}

#[derive(Debug, Clone, Serialize, Type)]
struct BulkDeleteAlertView {
    alert_id: String,
    kind: String,
    affected_doc_ids: Vec<String>,
    deleted_pages: u32,
    chars_removed: u32,
    created_at: i64,
    dismissed: bool,
}

fn read_sync_config(path: &std::path::Path) -> CommandResult<PersistedSyncConfig> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| String::from("同步配置损坏")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(PersistedSyncConfig::default())
        }
        Err(_) => Err(String::from("无法读取同步配置")),
    }
}

fn write_sync_config(path: &std::path::Path, config: &PersistedSyncConfig) -> CommandResult<()> {
    let bytes = serde_json::to_vec(config).map_err(|_| String::from("无法编码同步配置"))?;
    let temporary = path.with_extension("tmp");
    fs::write(&temporary, bytes).map_err(|_| String::from("无法保存同步配置"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&temporary, fs::Permissions::from_mode(0o600))
            .map_err(|_| String::from("无法设置同步配置权限"))?;
    }
    #[cfg(windows)]
    {
        if let Some(args) =
            sync_config_permission_args("windows", &temporary, env::var("USERNAME").ok().as_deref())
        {
            match Command::new("icacls").args(args).status() {
                Ok(status) if status.success() => {}
                Ok(status) => eprintln!("icacls exited with status {status}"),
                Err(error) => eprintln!("icacls unavailable: {error}"),
            }
        }
    }
    fs::rename(&temporary, path).map_err(|_| String::from("无法保存同步配置"))
}

#[cfg(any(windows, test))]
fn sync_config_permission_args(
    platform: &str,
    path: &Path,
    username: Option<&str>,
) -> Option<Vec<std::ffi::OsString>> {
    if platform != "windows" {
        return None;
    }
    let username = username.filter(|value| !value.is_empty())?;
    Some(vec![
        path.as_os_str().to_owned(),
        "/inheritance:r".into(),
        "/grant:r".into(),
        format!("{username}:(R,W)").into(),
    ])
}

fn sync_config_view(config: &PersistedSyncConfig) -> SyncConfigView {
    SyncConfigView {
        vps_url: config.vps_url.clone(),
        workspace_id: config.workspace_id.clone(),
        paired_device_id: config.device_id.clone(),
        vps_paired: config.token.as_ref().is_some_and(|value| !value.is_empty()),
        koofr_configured: has_saved_koofr_credentials(config),
        koofr_username: config.koofr_username.clone(),
        koofr_webdav_url: config.koofr_webdav_url.clone(),
    }
}

const KOOFR_CREDENTIALS_MISSING: &str = "请先在 Koofr 容灾备份中保存凭据";

fn has_saved_koofr_credentials(config: &PersistedSyncConfig) -> bool {
    config
        .koofr_username
        .as_ref()
        .is_some_and(|username| !username.trim().is_empty())
        && config
            .koofr_password
            .as_ref()
            .is_some_and(|password| !password.is_empty())
}

fn resolve_koofr_credentials(
    credentials: Option<KoofrCredentials>,
    config: &PersistedSyncConfig,
) -> CommandResult<(KoofrCredentials, Option<String>)> {
    if let Some(credentials) = credentials {
        return Ok((credentials, None));
    }
    match (&config.koofr_username, &config.koofr_password) {
        (Some(username), Some(password)) if !username.trim().is_empty() && !password.is_empty() => {
            Ok((
                KoofrCredentials {
                    username: username.clone(),
                    password: password.clone(),
                },
                config.koofr_webdav_url.clone(),
            ))
        }
        _ => Err(KOOFR_CREDENTIALS_MISSING.into()),
    }
}

fn koofr_client(
    credentials: Option<KoofrCredentials>,
    config: &PersistedSyncConfig,
) -> CommandResult<webdav::HttpWebDavClient> {
    let (credentials, url) = resolve_koofr_credentials(credentials, config)?;
    match url {
        Some(url) => webdav::HttpWebDavClient::with_base_url(credentials, url),
        None => webdav::HttpWebDavClient::new(credentials),
    }
}

#[derive(Serialize, Type)]
#[serde(rename_all = "snake_case")]
enum DiffKind {
    Added,
    Removed,
    Unchanged,
}

#[derive(Serialize, Type)]
struct PageEntry {
    node_id: String,
    doc_id: String,
    parent_id: Option<String>,
    title: String,
    icon: Option<String>,
    pinned: bool,
    deleted_at: Option<i64>,
    edited_after_delete: bool,
    opened_at: Option<i64>,
    updated_at: i64,
}

impl From<lyo_core::PageEntry> for PageEntry {
    fn from(source: lyo_core::PageEntry) -> Self {
        Self {
            node_id: source.node_id,
            doc_id: source.doc_id,
            parent_id: source.parent_id,
            title: source.title,
            icon: source.icon,
            pinned: source.pinned,
            deleted_at: source.deleted_at,
            edited_after_delete: source.edited_after_delete,
            opened_at: source.opened_at,
            updated_at: source.updated_at,
        }
    }
}

#[derive(Serialize, Type)]
struct SearchHit {
    doc_id: String,
    title: String,
    snippet: String,
    score: f64,
    opened_at: Option<i64>,
    deleted_at: Option<i64>,
}

impl From<lyo_core::PageSearchHit> for SearchHit {
    fn from(source: lyo_core::PageSearchHit) -> Self {
        Self {
            doc_id: source.doc_id,
            title: source.title,
            snippet: source.snippet,
            score: source.score,
            opened_at: source.opened_at,
            deleted_at: source.deleted_at,
        }
    }
}

#[derive(Serialize, Type)]
struct Backlink {
    source_doc_id: String,
    source_title: String,
    anchor: String,
    context: String,
    snippet: String,
}

impl From<lyo_core::BacklinkEntry> for Backlink {
    fn from(source: lyo_core::BacklinkEntry) -> Self {
        Self {
            source_doc_id: source.source_doc_id,
            source_title: source.source_title,
            anchor: source.anchor,
            context: source.context,
            snippet: source.snippet,
        }
    }
}

#[derive(Serialize, Type)]
struct OutlineItem {
    level: u8,
    title: String,
    anchor_id: String,
}

impl From<lyo_core::OutlineItem> for OutlineItem {
    fn from(source: lyo_core::OutlineItem) -> Self {
        Self {
            level: source.level,
            title: source.title,
            anchor_id: source.anchor_id,
        }
    }
}

#[derive(Serialize, Type)]
struct Revision {
    rev_id: String,
    doc_id: String,
    reason: String,
    title: String,
    created_at: i64,
}

impl From<lyo_core::RevisionRecord> for Revision {
    fn from(source: lyo_core::RevisionRecord) -> Self {
        Self {
            rev_id: source.rev_id,
            doc_id: source.doc_id,
            reason: source.reason,
            title: source.title,
            created_at: source.created_at,
        }
    }
}

#[derive(Serialize, Type)]
struct DiffBlock {
    kind: DiffKind,
    text: String,
}

impl From<lyo_core::DiffBlock> for DiffBlock {
    fn from(source: lyo_core::DiffBlock) -> Self {
        Self {
            kind: match source.kind {
                lyo_core::DiffKind::Added => DiffKind::Added,
                lyo_core::DiffKind::Removed => DiffKind::Removed,
                lyo_core::DiffKind::Unchanged => DiffKind::Unchanged,
            },
            text: source.text,
        }
    }
}

#[derive(Serialize, Type)]
struct VaultStatus {
    sync_state: String,
    pending_outbox: i64,
    last_sync_at: Option<i64>,
    last_snapshot_at: Option<i64>,
    last_backup_at: Option<i64>,
    vps_healthy: bool,
    koofr_healthy: bool,
    device_id: String,
    page_count: i64,
    trash_count: i64,
}

impl From<lyo_core::VaultStatus> for VaultStatus {
    fn from(source: lyo_core::VaultStatus) -> Self {
        Self {
            sync_state: source.sync_state,
            pending_outbox: source.pending_outbox,
            last_sync_at: source.last_sync_at,
            last_snapshot_at: source.last_snapshot_at,
            last_backup_at: source.last_backup_at,
            vps_healthy: source.vps_healthy,
            koofr_healthy: source.koofr_healthy,
            device_id: source.device_id,
            page_count: source.page_count,
            trash_count: source.trash_count,
        }
    }
}

#[tauri::command]
#[specta]
fn health_ping() -> HealthResponse {
    HealthResponse { ok: true }
}

#[tauri::command]
#[specta]
fn get_sync_config(state: State<'_, AppState>) -> CommandResult<SyncConfigView> {
    Ok(sync_config_view(&read_sync_config(
        &state.paths.sync_config,
    )?))
}

#[tauri::command]
#[specta]
fn pair_vps(
    state: State<'_, AppState>,
    vps_url: String,
    pairing_code: String,
    device_name: String,
) -> CommandResult<SyncConfigView> {
    let response = sync_client::HttpVpsTransport::pair_with_vps(
        &vps_url,
        &pairing_code,
        &device_name,
        "0.1.0",
    )
    .map_err(command_error)?;
    let mut config = read_sync_config(&state.paths.sync_config)?;
    let device_id = response.device_id.clone();
    state
        .vault
        .lock()
        .map_err(|_| String::from("资料库暂不可用"))?
        .set_device_id(&device_id)
        .map_err(command_error)?;
    config.vps_url = Some(vps_url.trim_end_matches('/').to_owned());
    config.workspace_id = Some(response.workspace_id);
    config.device_id = Some(response.device_id);
    config.token = Some(response.token);
    write_sync_config(&state.paths.sync_config, &config)?;
    Ok(sync_config_view(&config))
}

#[tauri::command]
#[specta]
fn save_koofr_sync_config(
    state: State<'_, AppState>,
    username: String,
    password: String,
    workspace_id: String,
    webdav_url: Option<String>,
) -> CommandResult<SyncConfigView> {
    if username.trim().is_empty() || password.is_empty() || workspace_id.trim().is_empty() {
        return Err(String::from("Koofr 同步配置不完整"));
    }
    if let Some(url) = &webdav_url {
        webdav::HttpWebDavClient::with_base_url(
            KoofrCredentials {
                username: username.clone(),
                password: password.clone(),
            },
            url.clone(),
        )
        .map_err(|_| String::from("Koofr WebDAV 地址无效"))?;
    }
    let mut config = read_sync_config(&state.paths.sync_config)?;
    config.koofr_username = Some(username.trim().to_owned());
    config.koofr_password = Some(password);
    config.koofr_workspace_id = Some(workspace_id.trim().to_owned());
    config.koofr_webdav_url = webdav_url;
    write_sync_config(&state.paths.sync_config, &config)?;
    Ok(sync_config_view(&config))
}

#[tauri::command]
#[specta]
fn trigger_sync(state: State<'_, AppState>) -> CommandResult<SyncRunSummary> {
    let config = read_sync_config(&state.paths.sync_config)?;
    let now = now_ms();
    let vault = state
        .vault
        .lock()
        .map_err(|_| String::from("资料库暂不可用"))?;
    let vault_device_id = vault.vault_status().map_err(command_error)?.device_id;
    let device_id = config
        .device_id
        .clone()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(vault_device_id);
    let mut vps = match (
        config.vps_url.as_deref(),
        config.workspace_id.as_deref(),
        Some(device_id.as_str()),
        config.token.as_deref(),
    ) {
        (Some(url), Some(workspace), Some(device), Some(token)) => Some(
            sync_client::HttpVpsTransport::new(url, workspace, device, token)
                .map_err(command_error)?,
        ),
        _ => None,
    };
    let mut koofr = match (
        has_saved_koofr_credentials(&config),
        config.koofr_workspace_id.as_deref(),
    ) {
        (true, Some(workspace)) => {
            let client =
                koofr_client(None, &config).map_err(|_| String::from("无法初始化 Koofr WebDAV"))?;
            Some(
                lyo_core::sync::KoofrWebDavTransport::new(client, workspace, &device_id)
                    .map_err(command_error)?,
            )
        }
        _ => None,
    };
    if vps.is_none() && koofr.is_none() {
        return Err(String::from("尚未配置任何同步通道"));
    }
    let engine = lyo_core::sync::SyncEngine::new();
    let report = engine
        .sync_once(
            &vault,
            &state.paths.blobs,
            vps.as_mut(),
            koofr.as_mut(),
            now,
        )
        .map_err(command_error)?;
    let vps_healthy = report.vps.as_ref().is_some_and(|health| health.healthy);
    let koofr_healthy = report.koofr.as_ref().is_some_and(|health| health.healthy);
    Ok(SyncRunSummary {
        vps_healthy,
        koofr_healthy,
        pushed: u32::try_from(report.pushed).unwrap_or(u32::MAX),
        pulled: u32::try_from(report.pulled).unwrap_or(u32::MAX),
        read_only: report.read_only
            || vps
                .as_ref()
                .is_some_and(sync_client::HttpVpsTransport::is_read_only),
        detail: if vps_healthy || koofr_healthy {
            String::from("同步完成")
        } else {
            String::from("同步通道不可用")
        },
    })
}

#[tauri::command]
#[specta]
fn list_bulk_delete_alerts(state: State<'_, AppState>) -> CommandResult<Vec<BulkDeleteAlertView>> {
    state.with_vault(|vault| {
        vault.list_bulk_delete_alerts().map(|alerts| {
            alerts
                .into_iter()
                .map(|alert| BulkDeleteAlertView {
                    alert_id: alert.alert_id,
                    kind: alert.kind,
                    affected_doc_ids: alert.affected_doc_ids,
                    deleted_pages: u32::try_from(alert.deleted_pages).unwrap_or(u32::MAX),
                    chars_removed: u32::try_from(alert.chars_removed).unwrap_or(u32::MAX),
                    created_at: alert.created_at,
                    dismissed: alert.dismissed,
                })
                .collect()
        })
    })
}

#[tauri::command]
#[specta]
fn undo_bulk_delete_alert(state: State<'_, AppState>, alert_id: String) -> CommandResult<()> {
    state.with_vault(|vault| vault.undo_bulk_delete_alert(&alert_id))
}

#[tauri::command]
#[specta]
fn dismiss_bulk_delete_alert(state: State<'_, AppState>, alert_id: String) -> CommandResult<()> {
    state.with_vault(|vault| vault.dismiss_bulk_delete_alert(&alert_id))
}

#[tauri::command]
#[specta]
fn list_pages(state: State<'_, AppState>) -> CommandResult<Vec<PageEntry>> {
    state.with_vault(|vault| {
        vault
            .list_tree()
            .map(|items| items.into_iter().map(Into::into).collect())
    })
}

#[tauri::command]
#[specta]
fn list_trash(state: State<'_, AppState>) -> CommandResult<Vec<PageEntry>> {
    state.with_vault(|vault| {
        vault
            .list_trash()
            .map(|items| items.into_iter().map(Into::into).collect())
    })
}

#[tauri::command]
#[specta]
fn list_recent(state: State<'_, AppState>, limit: u32) -> CommandResult<Vec<PageEntry>> {
    state.with_vault(|vault| {
        vault
            .list_recent(limit as usize)
            .map(|items| items.into_iter().map(Into::into).collect())
    })
}

#[tauri::command]
#[specta]
fn create_page(
    state: State<'_, AppState>,
    parent_id: Option<String>,
    title: String,
) -> CommandResult<String> {
    state.with_vault(|vault| vault.create_page(parent_id.as_deref(), &title))
}

#[tauri::command]
#[specta]
fn rename_page(state: State<'_, AppState>, doc_id: String, title: String) -> CommandResult<()> {
    state.with_vault(|vault| vault.rename_page(&doc_id, &title))
}

#[tauri::command]
#[specta]
fn set_page_icon(
    state: State<'_, AppState>,
    doc_id: String,
    icon: Option<String>,
) -> CommandResult<()> {
    state.with_vault(|vault| vault.set_page_icon(&doc_id, icon.as_deref()))
}

#[tauri::command]
#[specta]
fn move_page(
    state: State<'_, AppState>,
    doc_id: String,
    parent_id: Option<String>,
    index: u32,
) -> CommandResult<()> {
    state.with_vault(|vault| vault.move_page(&doc_id, parent_id.as_deref(), index as usize))
}

#[tauri::command]
#[specta]
fn toggle_pin(state: State<'_, AppState>, doc_id: String) -> CommandResult<bool> {
    state.with_vault(|vault| vault.toggle_pin(&doc_id))
}

#[tauri::command]
#[specta]
fn record_page_opened(state: State<'_, AppState>, doc_id: String) -> CommandResult<()> {
    state.with_vault(|vault| vault.record_page_opened(&doc_id, now_ms()))
}

#[tauri::command]
#[specta]
fn soft_delete_page(
    state: State<'_, AppState>,
    doc_id: String,
    include_children: bool,
) -> CommandResult<()> {
    use lyo_core::storage::TrashPageMode;
    let mode = if include_children {
        TrashPageMode::WithChildren
    } else {
        TrashPageMode::OnlyThis
    };
    state.with_vault(|vault| vault.soft_delete_page_with_mode(&doc_id, now_ms(), mode))
}

#[tauri::command]
#[specta]
fn restore_page(state: State<'_, AppState>, doc_id: String) -> CommandResult<()> {
    state.with_vault(|vault| vault.restore_page(&doc_id))
}

#[tauri::command]
#[specta]
fn purge_expired_trash(
    state: State<'_, AppState>,
    retention_days: u32,
) -> CommandResult<Vec<String>> {
    state.with_vault(|vault| vault.purge_expired_trash(now_ms(), i64::from(retention_days)))
}

#[tauri::command]
#[specta]
fn get_document_meta(state: State<'_, AppState>, doc_id: String) -> CommandResult<DocumentMeta> {
    state.with_vault(|vault| {
        let document = vault.load_document_state(&doc_id)?;
        let plain_text = vault.document_plain_text(&doc_id)?;
        let page = vault
            .list_tree()?
            .into_iter()
            .find(|page| page.doc_id == doc_id)
            .ok_or(lyo_core::CoreError::NotFound)?;
        Ok(DocumentMeta {
            doc_id,
            title: page.title,
            icon: page.icon,
            schema_version: document.schema_version,
            read_only: document.read_only,
            plain_text,
        })
    })
}

#[tauri::command]
#[specta]
fn search_pages(
    state: State<'_, AppState>,
    query: String,
    limit: u32,
) -> CommandResult<Vec<SearchHit>> {
    state.with_vault(|vault| {
        vault
            .search_pages(&query, limit as usize, false)
            .map(|items| items.into_iter().map(Into::into).collect())
    })
}

#[tauri::command]
#[specta]
fn list_backlinks(state: State<'_, AppState>, doc_id: String) -> CommandResult<Vec<Backlink>> {
    state.with_vault(|vault| {
        vault
            .list_backlinks(&doc_id)
            .map(|items| items.into_iter().map(Into::into).collect())
    })
}

#[tauri::command]
#[specta]
fn extract_outline(state: State<'_, AppState>, doc_id: String) -> CommandResult<Vec<OutlineItem>> {
    state.with_vault(|vault| {
        vault
            .extract_outline(&doc_id)
            .map(|items| items.into_iter().map(Into::into).collect())
    })
}

#[tauri::command]
#[specta]
fn list_revisions(state: State<'_, AppState>, doc_id: String) -> CommandResult<Vec<Revision>> {
    state.with_vault(|vault| {
        vault
            .list_revisions(&doc_id)
            .map(|items| items.into_iter().map(Into::into).collect())
    })
}

#[tauri::command]
#[specta]
fn create_revision(
    state: State<'_, AppState>,
    doc_id: String,
    reason: String,
) -> CommandResult<String> {
    state.with_vault(|vault| vault.create_revision(&doc_id, &reason))
}

#[tauri::command]
#[specta]
fn prune_revisions(state: State<'_, AppState>, doc_id: String) -> CommandResult<u32> {
    let removed = state.with_vault(|vault| vault.prune_revisions(&doc_id, now_ms()))?;
    u32::try_from(removed).map_err(|_| String::from("历史版本清理计数超出范围"))
}

#[tauri::command]
#[specta]
fn restore_revision(
    state: State<'_, AppState>,
    doc_id: String,
    rev_id: String,
) -> CommandResult<String> {
    state.with_vault(|vault| vault.restore_revision(&doc_id, &rev_id))
}

#[tauri::command]
#[specta]
fn diff_revision(
    state: State<'_, AppState>,
    doc_id: String,
    rev_id: String,
) -> CommandResult<Vec<DiffBlock>> {
    state.with_vault(|vault| {
        vault
            .diff_revision(&doc_id, &rev_id)
            .map(|items| items.into_iter().map(Into::into).collect())
    })
}

#[tauri::command]
#[specta]
async fn create_local_snapshot(app: AppHandle) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state.with_vault(|vault| {
            vault
                .create_local_snapshot(&state.paths.snapshots, now_ms())
                .map(|_| ())
        })
    })
    .await
    .map_err(|_| "本地快照任务中断")?
}

#[tauri::command]
#[specta]
fn get_vault_status(state: State<'_, AppState>) -> CommandResult<VaultStatus> {
    state.with_vault(|vault| vault.vault_status().map(Into::into))
}

#[tauri::command]
#[specta]
async fn upload_snapshot_to_koofr(
    app: AppHandle,
    credentials: Option<KoofrCredentials>,
) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let config = if credentials.is_none() {
            read_sync_config(&state.paths.sync_config)?
        } else {
            PersistedSyncConfig::default()
        };
        let mut sink = koofr_client(credentials, &config)?;
        let status = state.with_vault(VaultStorage::vault_status)?;
        let timestamp = status.last_snapshot_at.ok_or("请先创建本地快照")?;
        let snapshot = state
            .paths
            .snapshots
            .join(format!("lyo-{timestamp}.db.zst"));
        let upload = lyo_core::backup::prepare_snapshot_upload(&snapshot, &status.device_id)
            .map_err(command_error)?;
        upload.publish(&mut sink).map_err(command_error)?;
        state.with_vault(|vault| vault.record_successful_backup(now_ms()))
    })
    .await
    .map_err(|_| "Koofr 备份任务中断")?
}

#[tauri::command]
#[specta]
fn save_first_paint_cache(state: State<'_, AppState>, cache: FirstPaintCache) -> CommandResult<()> {
    let bytes = serde_json::to_vec(&cache).map_err(|_| "无法编码首屏缓存")?;
    // 不再取资料库锁：这个同步命令在主线程串行执行，写临时文件再 rename
    // 已经是原子的；持锁会让首屏缓存写入排队等长事务。
    let temporary = state.paths.first_paint.with_extension("tmp");
    fs::write(&temporary, bytes)
        .and_then(|()| fs::rename(&temporary, &state.paths.first_paint))
        .map_err(|_| String::from("无法保存首屏缓存"))
}

#[tauri::command]
#[specta]
fn load_first_paint_cache(state: State<'_, AppState>) -> CommandResult<Option<FirstPaintCache>> {
    match fs::read(&state.paths.first_paint) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).ok()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(String::from("无法读取首屏缓存")),
    }
}

#[tauri::command]
#[specta]
fn get_diagram_svg(state: State<'_, AppState>, cache_key: String) -> CommandResult<Option<String>> {
    state.with_vault(|vault| vault.get_diagram_svg(&cache_key))
}

#[tauri::command]
#[specta]
fn put_diagram_svg(
    state: State<'_, AppState>,
    cache_key: String,
    engine: String,
    svg: String,
) -> CommandResult<()> {
    state.with_vault(|vault| vault.put_diagram_svg(&cache_key, &engine, &svg))
}

#[tauri::command]
#[specta]
fn prune_diagram_cache(state: State<'_, AppState>, max_entries: u32) -> CommandResult<u32> {
    let removed = state.with_vault(|vault| vault.prune_diagram_cache(max_entries as usize))?;
    u32::try_from(removed).map_err(|_| String::from("图表缓存清理计数超出范围"))
}

const ATTACHMENT_TOO_LARGE: &str = "附件超过 50 MB 上限";

#[derive(Serialize, Type)]
struct AttachmentMeta {
    sha256: String,
    name: String,
    mime: String,
    size: u32,
}

#[derive(Serialize, Type)]
struct AttachmentBlobMeta {
    sha256: String,
    mime: String,
    size: u32,
}

impl TryFrom<BlobMeta> for AttachmentBlobMeta {
    type Error = String;

    fn try_from(meta: BlobMeta) -> CommandResult<Self> {
        Ok(Self {
            sha256: meta.sha256,
            mime: meta.mime,
            size: u32::try_from(meta.size).map_err(|_| "附件大小超出范围")?,
        })
    }
}

fn decode_attachment(data_base64: &str) -> CommandResult<Vec<u8>> {
    if data_base64.len() > MAX_ATTACHMENT_BYTES.div_ceil(3) * 4 {
        return Err(ATTACHMENT_TOO_LARGE.to_owned());
    }
    let bytes = STANDARD
        .decode(data_base64)
        .map_err(|_| "附件数据编码无效")?;
    if bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(ATTACHMENT_TOO_LARGE.to_owned());
    }
    Ok(bytes)
}

fn save_attachment(
    state: &AppState,
    name: &str,
    mime: &str,
    data_base64: &str,
) -> CommandResult<AttachmentMeta> {
    let bytes = decode_attachment(data_base64)?;
    let mime = if mime.trim().is_empty() {
        "application/octet-stream"
    } else {
        mime
    };
    let blob =
        state.with_vault(|vault| vault.put_blob(&state.paths.blobs, &bytes, mime, None, None))?;
    let blob = AttachmentBlobMeta::try_from(blob)?;
    Ok(AttachmentMeta {
        sha256: blob.sha256,
        name: sanitize_attachment_name(name),
        mime: blob.mime,
        size: blob.size,
    })
}

#[tauri::command]
#[specta]
async fn attachment_put(
    app: AppHandle,
    name: String,
    mime: String,
    data_base64: String,
) -> CommandResult<AttachmentMeta> {
    tauri::async_runtime::spawn_blocking(move || {
        save_attachment(&app.state::<AppState>(), &name, &mime, &data_base64)
    })
    .await
    .map_err(|_| "附件保存任务中断")?
}

#[tauri::command]
#[specta]
async fn attachment_read<R: tauri::Runtime>(
    app: AppHandle<R>,
    sha256: String,
) -> CommandResult<String> {
    tauri::async_runtime::spawn_blocking(move || read_attachment(&app.state::<AppState>(), &sha256))
        .await
        .map_err(|_| "附件读取任务中断")?
}

fn read_attachment(state: &AppState, sha256: &str) -> CommandResult<String> {
    if sha256.len() != 64 || !sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("附件 SHA-256 标识无效".to_owned());
    }
    let sha256 = sha256.to_ascii_lowercase();
    state
        .with_vault(|vault| vault.get_blob(&state.paths.blobs, &sha256))
        .map(|bytes| STANDARD.encode(bytes))
        .map_err(|_| "无法读取本机附件".to_owned())
}

#[tauri::command]
#[specta]
fn attachment_meta(
    state: State<'_, AppState>,
    sha256: String,
) -> CommandResult<Option<AttachmentBlobMeta>> {
    state
        .with_vault(|vault| vault.get_blob_meta(&state.paths.blobs, &sha256))?
        .map(AttachmentBlobMeta::try_from)
        .transpose()
}

#[derive(Deserialize, Type)]
struct SharedAttachmentRequest {
    name: String,
    mime: String,
    data_base64: String,
}

#[derive(Deserialize, Type)]
struct SharedContentRequest {
    title: Option<String>,
    text: Option<String>,
    url: Option<String>,
    attachments: Vec<SharedAttachmentRequest>,
}

#[derive(Serialize, Type)]
struct SharedCaptureResult {
    inbox_id: String,
    doc_id: String,
    title: String,
    imported_blobs: u32,
}

impl From<CoreCapture> for SharedCaptureResult {
    fn from(result: CoreCapture) -> Self {
        Self {
            inbox_id: result.inbox_id,
            doc_id: result.doc_id,
            title: result.title,
            imported_blobs: result.imported_blobs,
        }
    }
}

#[tauri::command]
#[specta]
async fn capture_shared_content(
    app: AppHandle,
    input: SharedContentRequest,
) -> CommandResult<SharedCaptureResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let attachments = input
            .attachments
            .into_iter()
            .map(|attachment| {
                Ok(SharedAttachmentInput {
                    bytes: decode_attachment(&attachment.data_base64)?,
                    name: attachment.name,
                    mime: attachment.mime,
                })
            })
            .collect::<CommandResult<Vec<_>>>()?;
        let input = SharedContentInput {
            title: input.title,
            text: input.text,
            url: input.url,
            attachments,
        };
        let state = app.state::<AppState>();
        state
            .with_vault(|vault| vault.capture_shared_to_inbox(&state.paths.blobs, &input))
            .map(Into::into)
    })
    .await
    .map_err(|_| "分享保存任务中断")?
}

#[derive(Deserialize)]
struct PendingShare {
    title: Option<String>,
    text: Option<String>,
    url: Option<String>,
    attachments: Vec<PendingAttachment>,
}

#[derive(Deserialize)]
struct PendingAttachment {
    file: String,
    name: String,
    mime: String,
}

fn invalid_share() -> CoreError {
    CoreError::InvalidInput("待保存的分享格式无效".into())
}

fn read_pending_file(directory: &Path, name: &str, max: usize) -> lyo_core::Result<Vec<u8>> {
    if name.is_empty() || name.contains("..") || name.contains(['/', '\\', ':', '\0']) {
        return Err(invalid_share());
    }
    let path = directory.join(name);
    let read_error = |error: std::io::Error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            invalid_share()
        } else {
            CoreError::Io(error.to_string())
        }
    };
    let metadata = fs::symlink_metadata(&path).map_err(read_error)?;
    if !metadata.is_file()
        || metadata.len() > max as u64
        || path.canonicalize().map_err(read_error)? != path
    {
        return Err(invalid_share());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(read_error)?
        .take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(read_error)?;
    if bytes.len() > max {
        return Err(invalid_share());
    }
    Ok(bytes)
}

fn import_pending_share(
    vault: &VaultStorage,
    paths: &AppPaths,
    directory: &Path,
    manifest: &str,
) -> lyo_core::Result<(CoreCapture, Vec<String>)> {
    let stem = manifest.strip_suffix(".json").ok_or_else(invalid_share)?;
    let (timestamp, key) = stem.split_once('-').ok_or_else(invalid_share)?;
    if timestamp.len() != 13
        || !timestamp.bytes().all(|byte| byte.is_ascii_digit())
        || key.len() != 32
    {
        return Err(invalid_share());
    }
    let capture_id = u128::from_str_radix(key, 16).map_err(|_| invalid_share())?;
    let bytes = read_pending_file(directory, manifest, 1024 * 1024)?;
    let pending: PendingShare = serde_json::from_slice(&bytes).map_err(|_| invalid_share())?;
    let mut files = Vec::new();
    let mut attachments = Vec::new();
    for (index, attachment) in pending.attachments.into_iter().enumerate() {
        if attachment.file != format!("{stem}-{index}.blob") {
            return Err(invalid_share());
        }
        let bytes = read_pending_file(directory, &attachment.file, MAX_ATTACHMENT_BYTES)?;
        files.push(attachment.file);
        attachments.push(SharedAttachmentInput {
            name: attachment.name,
            mime: attachment.mime,
            bytes,
        });
    }
    let input = SharedContentInput {
        title: pending.title,
        text: pending.text,
        url: pending.url,
        attachments,
    };
    let result = vault.capture_shared_to_inbox_with_id(&paths.blobs, &input, capture_id)?;
    Ok((result, files))
}

fn consume_pending_share(
    vault: &VaultStorage,
    paths: &AppPaths,
) -> lyo_core::Result<Option<CoreCapture>> {
    let io = |error: std::io::Error| CoreError::Io(error.to_string());
    let directory = match paths.pending_shares.canonicalize() {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io(error)),
    };
    let mut manifests = Vec::new();
    for entry in fs::read_dir(&directory).map_err(io)? {
        let entry = entry.map_err(io)?;
        if let Ok(name) = entry.file_name().into_string() {
            if name.ends_with(".json") {
                manifests.push(name);
            }
        }
    }
    manifests.sort_unstable();
    let mut first_error = None;
    for manifest in manifests {
        let path = directory.join(&manifest);
        match import_pending_share(vault, paths, &directory, &manifest) {
            Ok((capture, files)) => {
                // Leave the attachment files intact if removing the manifest fails.
                // A retry reuses the document ID even after the database commit.
                fs::remove_file(path).map_err(io)?;
                for file in files {
                    let _ = fs::remove_file(directory.join(file));
                }
                return Ok(Some(capture));
            }
            Err(error @ CoreError::InvalidInput(_)) => {
                // Preserve rejected payloads for recovery without blocking later shares.
                fs::rename(&path, directory.join(format!("{manifest}.invalid"))).map_err(io)?;
                first_error.get_or_insert(error);
            }
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }
    }
    first_error.map_or(Ok(None), Err)
}

#[tauri::command]
#[specta]
async fn take_pending_shared_capture(app: AppHandle) -> CommandResult<Option<SharedCaptureResult>> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state
            .with_vault(|vault| consume_pending_share(vault, &state.paths))
            .map(|result| result.map(Into::into))
    })
    .await
    .map_err(|_| "分享读取任务中断")?
}

fn attachment_cache_path(app: &AppHandle, sha256: &str, name: &str) -> CommandResult<PathBuf> {
    let cache = app.path().app_cache_dir().map_err(|_| "无法定位附件缓存")?;
    let state = app.state::<AppState>();
    materialize_attachment(&state.paths.blobs, &cache, sha256, name)
        .map_err(|_| "无法读取本机附件".to_owned())
}

#[cfg(target_os = "android")]
fn run_attachment_action(_path: &Path, _reveal: bool) -> CommandResult<()> {
    Err("Android 端暂不支持外部打开附件，请先保存到本机目录".to_owned())
}

#[cfg(not(target_os = "android"))]
fn run_attachment_action(path: &Path, reveal: bool) -> CommandResult<()> {
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("/usr/bin/open");
        if reveal {
            command.arg("-R");
        }
        command.arg("--").arg(path);
        command
    };
    #[cfg(target_os = "windows")]
    let mut command = {
        if reveal {
            let mut command = Command::new("explorer.exe");
            let mut argument = std::ffi::OsString::from("/select,");
            argument.push(path);
            command.arg(argument);
            command
        } else {
            use std::os::windows::process::CommandExt;
            let mut command = Command::new("cmd.exe");
            // Keep the command fixed and quote the path expansion. Windows
            // filenames cannot contain a quote, and delayed expansion is off.
            command
                .args(["/D", "/V:OFF", "/C"])
                .raw_arg("start \"\" \"%LYO_ATTACHMENT_PATH%\"")
                .env("LYO_ATTACHMENT_PATH", path);
            command
        }
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut command = {
        let mut command = Command::new("xdg-open");
        command.arg(if reveal {
            path.parent().ok_or("无法定位附件所在目录")?
        } else {
            path
        });
        command
    };
    #[cfg(target_os = "windows")]
    let launched = command.spawn().is_ok();
    #[cfg(not(target_os = "windows"))]
    let launched = command.output().is_ok_and(|output| output.status.success());
    if launched {
        Ok(())
    } else {
        Err("系统无法打开附件".to_owned())
    }
}

#[tauri::command]
#[specta]
async fn attachment_open(app: AppHandle, sha256: String, name: String) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        run_attachment_action(&attachment_cache_path(&app, &sha256, &name)?, false)
    })
    .await
    .map_err(|_| "附件打开任务中断")?
}

#[tauri::command]
#[specta]
async fn attachment_download(
    app: AppHandle,
    sha256: String,
    name: String,
) -> CommandResult<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let downloads = attachment_download_dir(&app)?;
        let path = copy_attachment_to_downloads(&state.paths.blobs, &downloads, &sha256, &name)
            .map_err(|_| "无法将附件保存到下载目录")?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|_| "附件下载任务中断")?
}

fn downloaded_attachment_path(downloads: &Path, requested: &Path) -> CommandResult<PathBuf> {
    let path = requested.canonicalize().map_err(|_| "找不到已下载的附件")?;
    let downloads = downloads.canonicalize().map_err(|_| "无法定位下载目录")?;
    if path.parent() != Some(downloads.as_path()) || !path.is_file() {
        return Err("找不到已下载的附件".to_owned());
    }
    Ok(path)
}

#[tauri::command]
#[specta]
async fn attachment_reveal(app: AppHandle, sha256: String, name: String) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = if sha256.is_empty() {
            let downloads = attachment_download_dir(&app)?;
            downloaded_attachment_path(&downloads, Path::new(&name))?
        } else {
            attachment_cache_path(&app, &sha256, &name)?
        };
        run_attachment_action(&path, true)
    })
    .await
    .map_err(|_| "附件定位任务中断")?
}

#[derive(Serialize, Type)]
struct MarkdownExportSummary {
    exported_pages: u32,
    exported_assets: u32,
    output_files: Vec<String>,
}
#[derive(Serialize, Type)]
struct PdfExportSummary {
    output_path: String,
    bytes_written: u64,
    elapsed_ms: u64,
    embedded_diagrams: u32,
    embedded_images: u32,
}
#[derive(Serialize, Type)]
struct ImportSummary {
    imported_pages: u32,
    created_doc_ids: Vec<String>,
    imported_blobs: u32,
    skipped_files: Vec<String>,
    warnings: Vec<String>,
}

#[cfg(any(target_os = "android", test))]
fn resolve_android_export_dir(
    document: Option<PathBuf>,
    app_data: Option<PathBuf>,
) -> Option<PathBuf> {
    document.or_else(|| app_data.map(|path| path.join("exports")))
}

#[cfg(any(target_os = "android", test))]
fn resolve_download_dir(
    downloads: Option<PathBuf>,
    document: Option<PathBuf>,
    app_data: Option<PathBuf>,
) -> Option<PathBuf> {
    downloads.or_else(|| document.or(app_data).map(|path| path.join("downloads")))
}

fn attachment_download_dir(app: &AppHandle) -> CommandResult<PathBuf> {
    let path = app.path();
    #[cfg(target_os = "android")]
    let directory = resolve_download_dir(
        path.download_dir().ok(),
        path.document_dir().ok(),
        path.app_local_data_dir().ok(),
    );
    #[cfg(not(target_os = "android"))]
    let directory = path.download_dir().ok();
    directory.ok_or_else(|| "无法定位下载目录".to_owned())
}

#[tauri::command]
#[specta]
fn default_export_dir(_app: AppHandle) -> CommandResult<String> {
    #[cfg(target_os = "android")]
    {
        let paths = _app.path();
        return resolve_android_export_dir(
            paths.document_dir().ok(),
            paths.app_local_data_dir().ok(),
        )
        .map(|path| path.to_string_lossy().into_owned())
        .ok_or_else(|| "无法定位导出目录".to_owned());
    }
    #[cfg(not(target_os = "android"))]
    Ok(export_dir_for_environment(
        env::var_os("HOME"),
        env::var_os("USERPROFILE"),
    ))
}

#[cfg(not(target_os = "android"))]
fn export_dir_for_environment(
    home: Option<std::ffi::OsString>,
    userprofile: Option<std::ffi::OsString>,
) -> String {
    home.filter(|value| !value.is_empty())
        .or_else(|| userprofile.filter(|value| !value.is_empty()))
        .map(|home| PathBuf::from(home).join("Documents"))
        .unwrap_or_else(env::temp_dir)
        .to_string_lossy()
        .into_owned()
}

#[tauri::command]
#[specta]
async fn export_markdown(
    app: AppHandle,
    doc_id: Option<String>,
    output_dir: String,
    include_children: bool,
) -> CommandResult<MarkdownExportSummary> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state.with_vault(|vault| {
            let report = if include_children {
                vault.export_subtree_markdown(
                    doc_id.as_deref(),
                    PathBuf::from(&output_dir).as_path(),
                    &state.paths.blobs,
                )?
            } else {
                let id = doc_id.ok_or(lyo_core::CoreError::InvalidInput(String::from(
                    "请选择页面",
                )))?;
                vault.export_page_markdown(
                    &id,
                    PathBuf::from(&output_dir).as_path(),
                    &state.paths.blobs,
                )?
            };
            Ok(MarkdownExportSummary {
                exported_pages: report.exported_pages as u32,
                exported_assets: report.exported_assets as u32,
                output_files: report.output_files,
            })
        })
    })
    .await
    .map_err(|_| String::from("Markdown 导出任务中断"))?
}

#[tauri::command]
#[specta]
async fn export_pdf(
    app: AppHandle,
    doc_id: String,
    output_path: String,
    theme: String,
) -> CommandResult<PdfExportSummary> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state.with_vault(|vault| {
            let report = vault.export_page_pdf(
                &doc_id,
                PathBuf::from(&output_path).as_path(),
                &state.paths.blobs,
                &theme,
            )?;
            Ok(PdfExportSummary {
                output_path: report.output_path,
                bytes_written: report.bytes_written as u64,
                elapsed_ms: report.elapsed_ms as u64,
                embedded_diagrams: report.embedded_diagrams as u32,
                embedded_images: report.embedded_images as u32,
            })
        })
    })
    .await
    .map_err(|_| String::from("PDF 导出任务中断"))?
}

#[tauri::command]
#[specta]
async fn import_markdown(
    app: AppHandle,
    source_path: String,
    parent_id: Option<String>,
) -> CommandResult<ImportSummary> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state.with_vault(|vault| {
            let report = vault.import_markdown_path(
                PathBuf::from(&source_path).as_path(),
                parent_id.as_deref(),
                &state.paths.blobs,
            )?;
            Ok(ImportSummary {
                imported_pages: report.imported_pages as u32,
                created_doc_ids: report.created_doc_ids,
                imported_blobs: report.imported_blobs as u32,
                skipped_files: report.skipped_files,
                warnings: report.warnings,
            })
        })
    })
    .await
    .map_err(|_| String::from("Markdown 导入任务中断"))?
}

#[tauri::command]
#[specta]
async fn import_wolai(
    app: AppHandle,
    source_path: String,
    parent_id: Option<String>,
) -> CommandResult<ImportSummary> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state.with_vault(|vault| {
            let report = vault.import_wolai_path(
                PathBuf::from(&source_path).as_path(),
                parent_id.as_deref(),
                &state.paths.blobs,
            )?;
            Ok(ImportSummary {
                imported_pages: report.imported_pages as u32,
                created_doc_ids: report.created_doc_ids,
                imported_blobs: report.imported_blobs as u32,
                skipped_files: report.skipped_files,
                warnings: report.warnings,
            })
        })
    })
    .await
    .map_err(|_| String::from("wolai 导入任务中断"))?
}

#[tauri::command]
fn load_document_snapshot_bytes(
    state: State<'_, AppState>,
    doc_id: String,
) -> CommandResult<tauri::ipc::Response> {
    state.with_vault(|vault| {
        vault
            .load_document_state(&doc_id)
            .map(|document| tauri::ipc::Response::new(document.snapshot))
    })
}

#[tauri::command]
fn apply_document_update_bytes(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> CommandResult<bool> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(String::from("需要二进制文档更新"));
    };
    let header = |key| {
        request
            .headers()
            .get(key)
            .and_then(|value| value.to_str().ok())
            .ok_or_else(|| format!("缺少文档更新请求头 {key}"))
    };
    let doc_id = header("x-doc-id")?;
    let batch_id = header("x-batch-id")?;
    let origin = header("x-origin")?;
    state.with_vault(|vault| {
        if origin == "local" {
            let (changed, created) = vault.save_document_update_with_change(
                doc_id,
                batch_id,
                bytes,
                origin,
                now_ms(),
            )?;
            // 只在真的产生自动版本后 prune，避免每次防抖保存都扫描版本表。
            if created {
                vault.prune_revisions(doc_id, now_ms())?;
            }
            Ok(changed)
        } else {
            vault.apply_document_update(doc_id, batch_id, bytes, origin)?;
            Ok(true)
        }
    })
}

pub fn typed_commands() -> Commands<tauri::Wry> {
    Commands(
        Arc::new(tauri::generate_handler![
            default_export_dir,
            export_markdown,
            export_pdf,
            import_markdown,
            import_wolai,
            health_ping,
            get_sync_config,
            pair_vps,
            save_koofr_sync_config,
            trigger_sync,
            list_bulk_delete_alerts,
            undo_bulk_delete_alert,
            dismiss_bulk_delete_alert,
            list_pages,
            list_trash,
            list_recent,
            create_page,
            rename_page,
            set_page_icon,
            move_page,
            toggle_pin,
            record_page_opened,
            soft_delete_page,
            restore_page,
            purge_expired_trash,
            get_document_meta,
            search_pages,
            list_backlinks,
            extract_outline,
            list_revisions,
            create_revision,
            prune_revisions,
            restore_revision,
            diff_revision,
            create_local_snapshot,
            get_vault_status,
            upload_snapshot_to_koofr,
            save_first_paint_cache,
            load_first_paint_cache,
            get_diagram_svg,
            put_diagram_svg,
            prune_diagram_cache,
            capture_shared_content,
            take_pending_shared_capture,
            attachment_put,
            attachment_read,
            attachment_meta,
            attachment_open,
            attachment_download,
            attachment_reveal,
            load_document_snapshot_bytes,
            apply_document_update_bytes,
        ]),
        Arc::new(|types| CollectedCommands {
            functions: specta::function::collect_functions![
                default_export_dir,
                export_markdown,
                export_pdf,
                import_markdown,
                import_wolai,
                health_ping,
                get_sync_config,
                pair_vps,
                save_koofr_sync_config,
                trigger_sync,
                list_bulk_delete_alerts,
                undo_bulk_delete_alert,
                dismiss_bulk_delete_alert,
                list_pages,
                list_trash,
                list_recent,
                create_page,
                rename_page,
                set_page_icon,
                move_page,
                toggle_pin,
                record_page_opened,
                soft_delete_page,
                restore_page,
                purge_expired_trash,
                get_document_meta,
                search_pages,
                list_backlinks,
                extract_outline,
                list_revisions,
                create_revision,
                prune_revisions,
                restore_revision,
                diff_revision,
                create_local_snapshot,
                get_vault_status,
                upload_snapshot_to_koofr,
                save_first_paint_cache,
                load_first_paint_cache,
                get_diagram_svg,
                put_diagram_svg,
                prune_diagram_cache,
                capture_shared_content,
                take_pending_shared_capture,
                attachment_put,
                attachment_read::<tauri::Wry>,
                attachment_meta,
                attachment_open,
                attachment_download,
                attachment_reveal
            ](types),
            accessor_names: std::collections::BTreeMap::new(),
        }),
    )
}

#[cfg(target_os = "android")]
#[allow(non_snake_case)]
#[jni::jni_mangle("com.lyo.app.MainActivity")]
pub fn initRustls<'local>(
    mut env: jni::EnvUnowned<'local>,
    _activity: jni::objects::JObject<'local>,
    context: jni::objects::JObject<'local>,
) {
    env.with_env(|env| rustls_platform_verifier::android::init_with_env(env, context))
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let commands = tauri_specta::Builder::<tauri::Wry>::new().commands(typed_commands());
    let mut context = tauri::generate_context!();
    if let Some(policy) = context.config_mut().app.security.csp.as_mut() {
        // Mermaid's layout and SVG output use inline styles. Resource URLs
        // within those styles still follow the app's default source policy.
        let mut directives: std::collections::HashMap<
            String,
            tauri::utils::config::CspDirectiveSources,
        > = policy.clone().into();
        directives.entry("style-src".into()).or_insert_with(|| {
            tauri::utils::config::CspDirectiveSources::List(vec![
                "'self'".into(),
                "'unsafe-inline'".into(),
            ])
        });
        #[cfg(target_os = "android")]
        if let Some(connect) = directives.get_mut("connect-src") {
            // Android delivers IPC responses through Wry's virtual local origin.
            connect.push("http://ipc.localhost");
        }
        *policy = tauri::utils::config::Csp::DirectiveMap(directives);
    }
    let mut initial_windows = Vec::new();
    for window in &mut context.config_mut().app.windows {
        if window.create {
            initial_windows.push(window.clone());
            window.create = false;
        }
    }
    let result = tauri::Builder::default()
        .setup(move |app| {
            let root = match env::var_os("LYO_DATA_DIR") {
                Some(path) => PathBuf::from(path),
                #[cfg(target_os = "android")]
                None => app.path().app_local_data_dir()?.join("files").join("Lyo"),
                #[cfg(not(target_os = "android"))]
                None => app.path().app_local_data_dir()?.join("Lyo"),
            };
            app.manage(AppState::open(root).map_err(std::io::Error::other)?);
            for config in &initial_windows {
                tauri::WebviewWindowBuilder::from_config(app, config)?
                    .on_web_resource_request(|request, response| {
                        use tauri::http::header::{HeaderValue, CONTENT_SECURITY_POLICY};
                        if request.uri().path() == "/plantuml-sandbox.html" {
                            // Tauri also serves HTML with the app's CSP header. Let the
                            // sandbox's stricter policy apply to its own document.
                            response.headers_mut().insert(
                                CONTENT_SECURITY_POLICY,
                                HeaderValue::from_static(
                                    "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data:;",
                                ),
                            );
                        }
                    })
                    .build()?;
            }
            Ok(())
        })
        .invoke_handler(commands.invoke_handler())
        .run(context);
    if let Err(error) = result {
        eprintln!("{error}");
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;
    use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponseBody};
    use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY};
    use tauri::webview::InvokeRequest;

    #[test]
    fn ac_015_05_pending_share_consumes_in_order_and_quarantines_invalid_manifests() {
        let root =
            env::temp_dir().join(format!("lyo-f015-ipc-{}-{}", std::process::id(), now_ms()));
        let state = AppState::open(root.clone()).expect("open vault");
        let queue = &state.paths.pending_shares;
        fs::create_dir(queue).expect("queue");
        let invalid = "1234567890000-00000000000000000000000000000001.json";
        fs::write(
            queue.join(invalid),
            r#"{"attachments":[{"file":"../lyo.db","name":"bad","mime":"text/plain"}]}"#,
        )
        .expect("invalid manifest");
        let first = "1234567890001-00000000000000000000000000000002";
        let first_json = queue.join(format!("{first}.json"));
        let file = format!("{first}-0.blob");
        fs::write(queue.join(&file), b"attachment bytes").expect("attachment");
        let manifest = serde_json::json!({
            "text": "first share",
            "attachments": [{"file": file, "name": "report.txt", "mime": "text/plain"}]
        });
        fs::write(&first_json, manifest.to_string()).expect("first");
        let second = queue.join("1234567890002-00000000000000000000000000000003.json");
        fs::write(&second, r#"{"text":"second share","attachments":[]}"#).expect("second");

        let consume = || state.with_vault(|vault| consume_pending_share(vault, &state.paths));
        let captured = consume().expect("consume").expect("first capture");
        assert_eq!(captured.title, "first share");
        assert_eq!(captured.imported_blobs, 1);
        assert!(!first_json.exists());
        assert!(!queue.join(&file).exists());
        assert!(queue.join(format!("{invalid}.invalid")).is_file());
        assert!(root.join("lyo.db").is_file());
        assert!(second.is_file());
        assert_eq!(
            consume().expect("consume").expect("second capture").title,
            "second share"
        );
        assert!(consume().expect("empty queue").is_none());
        drop(state);
        fs::remove_dir_all(root).expect("clean sandbox");
    }

    #[test]
    fn ac_015_06_android_paths_fall_back_to_app_data() {
        let root = PathBuf::from("app-local");
        let documents = PathBuf::from("documents");
        let downloads = PathBuf::from("system-downloads");
        assert_eq!(
            resolve_android_export_dir(Some(documents.clone()), Some(root.clone())),
            Some(documents.clone())
        );
        assert_eq!(
            resolve_android_export_dir(None, Some(root.clone())),
            Some(root.join("exports"))
        );
        assert_eq!(
            resolve_download_dir(
                Some(downloads.clone()),
                Some(documents.clone()),
                Some(root.clone())
            ),
            Some(downloads)
        );
        assert_eq!(
            resolve_download_dir(None, Some(documents.clone()), Some(root.clone())),
            Some(documents.join("downloads"))
        );
        assert_eq!(
            resolve_download_dir(None, None, Some(root.clone())),
            Some(root.join("downloads"))
        );
        assert_eq!(resolve_download_dir(None, None, None), None);
    }

    #[test]
    // AC-023-04
    fn ac_023_04_export_directory_falls_back_to_temp_without_home() {
        assert_eq!(
            export_dir_for_environment(None, None),
            env::temp_dir().to_string_lossy()
        );
        assert_eq!(
            export_dir_for_environment(Some("/home/lyo".into()), None),
            PathBuf::from("/home/lyo")
                .join("Documents")
                .to_string_lossy()
        );
    }

    #[test]
    // AC-014-03
    fn ac_014_03_export_directory_uses_userprofile_before_temp() {
        assert_eq!(
            export_dir_for_environment(None, Some("C:\\Users\\lyo".into())),
            PathBuf::from("C:\\Users\\lyo")
                .join("Documents")
                .to_string_lossy()
        );
    }

    #[test]
    fn ac_014_03_builds_windows_sync_acl_arguments_without_running_icacls() {
        let args =
            sync_config_permission_args("windows", Path::new("sync-config.json"), Some("lyo"))
                .expect("windows acl args");
        assert_eq!(
            args.get(1).and_then(|value| value.to_str()),
            Some("/inheritance:r")
        );
        assert_eq!(
            args.get(2).and_then(|value| value.to_str()),
            Some("/grant:r")
        );
        assert_eq!(
            args.get(3).and_then(|value| value.to_str()),
            Some("lyo:(R,W)")
        );
        assert!(
            sync_config_permission_args("unix", Path::new("sync-config.json"), Some("lyo"))
                .is_none()
        );
    }

    #[test]
    fn ac_023_05_resolves_saved_koofr_credentials_and_webdav_url() {
        let config = PersistedSyncConfig {
            koofr_username: Some("saved@example.test".into()),
            koofr_password: Some("test-password".into()),
            koofr_webdav_url: Some("https://example.test/dav".into()),
            ..PersistedSyncConfig::default()
        };
        let (credentials, url) = resolve_koofr_credentials(None, &config).expect("saved account");
        assert_eq!(credentials.username, "saved@example.test");
        assert_eq!(credentials.password, "test-password");
        assert_eq!(url.as_deref(), Some("https://example.test/dav"));

        let alternate = KoofrCredentials {
            username: "alternate@example.test".into(),
            password: "other-password".into(),
        };
        let (credentials, url) =
            resolve_koofr_credentials(Some(alternate), &config).expect("explicit account");
        assert_eq!(credentials.username, "alternate@example.test");
        assert_eq!(credentials.password, "other-password");
        assert_eq!(url, None);
    }

    #[test]
    fn ac_023_05_reports_missing_or_incomplete_koofr_credentials() {
        let config = PersistedSyncConfig {
            koofr_username: Some("saved@example.test".into()),
            ..PersistedSyncConfig::default()
        };
        for config in [PersistedSyncConfig::default(), config] {
            assert_eq!(
                resolve_koofr_credentials(None, &config).err().as_deref(),
                Some("请先在 Koofr 容灾备份中保存凭据"),
            );
        }
    }

    #[test]
    // AC-021-01
    fn attachment_put_rejects_oversized_and_invalid_payloads_without_residue() {
        let sandbox = std::env::temp_dir().join(format!("lyo-f021-put-{}", std::process::id()));
        let _ = fs::remove_dir_all(&sandbox);
        let state = AppState::open(sandbox.clone()).expect("test vault");
        let encoded = "A".repeat(MAX_ATTACHMENT_BYTES.div_ceil(3) * 4);
        let error = save_attachment(&state, "large.pdf", "application/pdf", &encoded)
            .err()
            .expect("decoded payload exceeds limit by one byte");
        assert_eq!(error, ATTACHMENT_TOO_LARGE);
        assert!(save_attachment(&state, "invalid.pdf", "application/pdf", "?").is_err());
        assert_eq!(
            fs::read_dir(&state.paths.blobs)
                .expect("CAS entries")
                .count(),
            0
        );
        for channel in ["vps", "koofr"] {
            assert!(state
                .with_vault(|vault| vault.list_pending_blob_uploads(channel))
                .expect("no pending metadata")
                .is_empty());
        }
        drop(encoded);
        let saved = save_attachment(&state, " report/summary.pdf ", "application/pdf", "YWJj")
            .expect("save valid attachment");
        assert_eq!(saved.name, "reportsummary.pdf");
        assert_eq!(saved.size, 3);
        let meta = state
            .with_vault(|vault| vault.get_blob_meta(&state.paths.blobs, &saved.sha256))
            .expect("query metadata")
            .expect("local blob");
        assert_eq!(meta.mime, saved.mime);
        assert_eq!(meta.size, u64::from(saved.size));
        drop(state);
        fs::remove_dir_all(sandbox).expect("remove test vault");
    }

    #[test]
    // AC-025-04
    fn attachment_read_ipc_validates_hash_and_returns_only_verified_bytes() {
        let sandbox = env::temp_dir().join(format!("lyo-f025-read-{}", std::process::id()));
        let _ = fs::remove_dir_all(&sandbox);
        let state = AppState::open(sandbox.clone()).expect("test vault");
        let saved =
            save_attachment(&state, "image.png", "image/png", "AP+A").expect("local attachment");
        let path = lyo_core::blobs::BlobStore::new(state.paths.blobs.clone())
            .path_for(&saved.sha256)
            .expect("blob path");
        let app = mock_builder()
            .manage(state)
            .invoke_handler(tauri::generate_handler![attachment_read])
            .build(mock_context(noop_assets()))
            .expect("mock app");
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("mock window");
        let read = |sha256: &str| {
            get_ipc_response(
                &window,
                InvokeRequest {
                    cmd: "attachment_read".into(),
                    body: InvokeBody::Json(serde_json::json!({ "sha256": sha256 })),
                    headers: Default::default(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: "tauri://localhost".parse().expect("IPC origin"),
                    invoke_key: INVOKE_KEY.into(),
                },
            )
            .map(|body| body.deserialize::<String>().expect("base64 bytes"))
        };
        assert_eq!(read(&saved.sha256).expect("valid attachment"), "AP+A");
        assert_eq!(
            read(&saved.sha256.to_uppercase()).expect("uppercase hash"),
            "AP+A"
        );
        for invalid in ["../image", &"g".repeat(64), &"a".repeat(63)] {
            assert_eq!(
                read(invalid),
                Err(serde_json::json!("附件 SHA-256 标识无效"))
            );
        }
        fs::write(&path, b"bad").expect("simulate checksum mismatch");
        assert_eq!(
            read(&saved.sha256),
            Err(serde_json::json!("无法读取本机附件"))
        );
        fs::remove_file(path).expect("simulate missing blob");
        assert_eq!(
            read(&saved.sha256),
            Err(serde_json::json!("无法读取本机附件"))
        );
        drop(window);
        drop(app);
        fs::remove_dir_all(sandbox).expect("remove test vault");
    }

    #[test]
    // AC-008-02
    fn diagram_cache_ipc_persists_svg_and_prunes_by_last_use() {
        let app = mock_builder()
            .manage(AppState {
                vault: Mutex::new(VaultStorage::open_in_memory().expect("vault")),
                paths: AppPaths {
                    snapshots: PathBuf::new(),
                    first_paint: PathBuf::new(),
                    blobs: PathBuf::new(),
                    pending_shares: PathBuf::new(),
                    sync_config: PathBuf::new(),
                },
            })
            .invoke_handler(tauri::generate_handler![
                get_diagram_svg,
                put_diagram_svg,
                prune_diagram_cache,
            ])
            .build(mock_context(noop_assets()))
            .expect("mock app");
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("mock window");
        let invoke = |cmd: &str, json| {
            get_ipc_response(
                &window,
                InvokeRequest {
                    cmd: cmd.into(),
                    body: InvokeBody::Json(json),
                    headers: Default::default(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: "tauri://localhost".parse().expect("IPC origin"),
                    invoke_key: INVOKE_KEY.into(),
                },
            )
            .expect("diagram cache IPC")
        };
        let read = |key: &str| -> Option<String> {
            invoke("get_diagram_svg", serde_json::json!({ "cacheKey": key }))
                .deserialize()
                .expect("cached SVG")
        };
        let first = "a".repeat(64);
        let second = "b".repeat(64);
        assert_eq!(read(&first), None);
        for key in [&first, &second] {
            invoke(
                "put_diagram_svg",
                serde_json::json!({ "cacheKey": key, "engine": "mermaid", "svg": "<svg/>" }),
            );
        }
        std::thread::sleep(std::time::Duration::from_millis(3));
        assert_eq!(read(&first).as_deref(), Some("<svg/>"));
        let removed: u32 = invoke(
            "prune_diagram_cache",
            serde_json::json!({ "maxEntries": 1 }),
        )
        .deserialize()
        .expect("number of evictions");
        assert_eq!(removed, 1);
        assert_eq!(read(&first).as_deref(), Some("<svg/>"));
        assert_eq!(read(&second), None);
    }

    #[test]
    // AC-007-01
    fn raw_ipc_imports_loro_updates_and_returns_binary_snapshots() -> Result<(), String> {
        let vault = VaultStorage::open_in_memory().expect("vault");
        let app = mock_builder()
            .manage(AppState {
                vault: Mutex::new(vault),
                paths: AppPaths {
                    snapshots: PathBuf::new(),
                    first_paint: PathBuf::new(),
                    blobs: PathBuf::new(),
                    pending_shares: PathBuf::new(),
                    sync_config: PathBuf::new(),
                },
            })
            .invoke_handler(tauri::generate_handler![
                create_page,
                load_document_snapshot_bytes,
                apply_document_update_bytes,
            ])
            .build(mock_context(noop_assets()))
            .expect("build mock app");
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("mock window");
        let invoke = |cmd: &str, body, headers| {
            get_ipc_response(
                &window,
                InvokeRequest {
                    cmd: String::from(cmd),
                    body,
                    headers,
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: "tauri://localhost".parse().expect("IPC origin"),
                    invoke_key: String::from(INVOKE_KEY),
                },
            )
        };
        let id: String = invoke(
            "create_page",
            InvokeBody::Json(serde_json::json!({ "title": "笔记" })),
            Default::default(),
        )
        .expect("create page")
        .deserialize()
        .expect("page ID");
        let response = || {
            invoke(
                "load_document_snapshot_bytes",
                InvokeBody::Json(serde_json::json!({ "docId": id })),
                Default::default(),
            )
            .expect("load")
        };
        let InvokeResponseBody::Raw(initial) = response() else {
            return Err(String::from(
                "expected a raw application/octet-stream response",
            ));
        };
        let editor = loro::LoroDoc::from_snapshot(&initial).expect("load Loro");
        editor
            .get_text("content")
            .insert(0, "二进制内容")
            .expect("edit");
        let update = editor
            .export(loro::ExportMode::all_updates())
            .expect("export");
        let mut headers = tauri::http::HeaderMap::new();
        headers.insert("x-doc-id", id.parse().expect("doc header"));
        headers.insert("x-batch-id", "test-batch".parse().expect("batch header"));
        headers.insert("x-origin", "local".parse().expect("origin header"));
        assert!(invoke(
            "apply_document_update_bytes",
            InvokeBody::Json(serde_json::json!([])),
            headers.clone()
        )
        .is_err());
        invoke(
            "apply_document_update_bytes",
            InvokeBody::Raw(update),
            headers,
        )
        .expect("persist raw update");
        let InvokeResponseBody::Raw(bytes) = response() else {
            return Err(String::from("expected raw snapshot"));
        };
        let saved = loro::LoroDoc::from_snapshot(&bytes).expect("saved snapshot");
        assert_eq!(saved.get_text("content").to_string(), "二进制内容");
        Ok(())
    }
}
