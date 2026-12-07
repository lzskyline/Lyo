// GENERATED FILE — DO NOT EDIT
/* Types */
export type AttachmentBlobMeta = {
	sha256: string,
	mime: string,
	size: number,
};

export type AttachmentMeta = {
	sha256: string,
	name: string,
	mime: string,
	size: number,
};

export type Backlink = {
	source_doc_id: string,
	source_title: string,
	anchor: string,
	context: string,
	snippet: string,
};

export type BulkDeleteAlertView = {
	alert_id: string,
	kind: string,
	affected_doc_ids: string[],
	deleted_pages: number,
	chars_removed: number,
	created_at: number,
	dismissed: boolean,
};

export type DiffBlock = {
	kind: DiffKind,
	text: string,
};

export type DiffKind = "added" | "removed" | "unchanged";

export type DocumentMeta = DocumentMeta_Serialize | DocumentMeta_Deserialize;

export type DocumentMeta_Deserialize = {
	doc_id: string,
	title: string,
	icon?: string | null,
	schema_version: number,
	read_only: boolean,
	plain_text: string,
};

export type DocumentMeta_Serialize = {
	doc_id: string,
	title: string,
	icon: string | null,
	schema_version: number,
	read_only: boolean,
	plain_text: string,
};

export type FirstPaintCache = {
	doc_id: string,
	html: string,
};

export type HealthResponse = {
	ok: boolean,
};

export type ImportSummary = {
	imported_pages: number,
	created_doc_ids: string[],
	imported_blobs: number,
	skipped_files: string[],
	warnings: string[],
};

export type KoofrCredentials = {
	username: string,
	password: string,
};

export type MarkdownExportSummary = {
	exported_pages: number,
	exported_assets: number,
	output_files: string[],
};

export type OutlineItem = {
	level: number,
	title: string,
	anchor_id: string,
};

export type PageEntry = PageEntry_Serialize | PageEntry_Deserialize;

export type PageEntry_Deserialize = {
	node_id: string,
	doc_id: string,
	parent_id?: string | null,
	title: string,
	icon?: string | null,
	pinned: boolean,
	deleted_at?: number | null,
	edited_after_delete: boolean,
	opened_at?: number | null,
	updated_at: number,
};

export type PageEntry_Serialize = {
	node_id: string,
	doc_id: string,
	parent_id: string | null,
	title: string,
	icon: string | null,
	pinned: boolean,
	deleted_at: number | null,
	edited_after_delete: boolean,
	opened_at: number | null,
	updated_at: number,
};

export type PdfExportSummary = {
	output_path: string,
	bytes_written: number,
	elapsed_ms: number,
	embedded_diagrams: number,
	embedded_images: number,
};

export type Revision = {
	rev_id: string,
	doc_id: string,
	reason: string,
	title: string,
	created_at: number,
};

export type SearchHit = SearchHit_Serialize | SearchHit_Deserialize;

export type SearchHit_Deserialize = {
	doc_id: string,
	title: string,
	snippet: string,
	score: number | null,
	opened_at?: number | null,
	deleted_at?: number | null,
};

export type SearchHit_Serialize = {
	doc_id: string,
	title: string,
	snippet: string,
	score: number | null,
	opened_at: number | null,
	deleted_at: number | null,
};

export type SharedAttachmentRequest = {
	name: string,
	mime: string,
	data_base64: string,
};

export type SharedCaptureResult = {
	inbox_id: string,
	doc_id: string,
	title: string,
	imported_blobs: number,
};

export type SharedContentRequest = SharedContentRequest_Serialize | SharedContentRequest_Deserialize;

export type SharedContentRequest_Deserialize = {
	title?: string | null,
	text?: string | null,
	url?: string | null,
	attachments: SharedAttachmentRequest[],
};

export type SharedContentRequest_Serialize = {
	title: string | null,
	text: string | null,
	url: string | null,
	attachments: SharedAttachmentRequest[],
};

export type SyncConfigView = SyncConfigView_Serialize | SyncConfigView_Deserialize;

export type SyncConfigView_Deserialize = {
	vps_url?: string | null,
	workspace_id?: string | null,
	paired_device_id?: string | null,
	vps_paired: boolean,
	koofr_configured: boolean,
	koofr_username?: string | null,
	koofr_webdav_url?: string | null,
};

export type SyncConfigView_Serialize = {
	vps_url: string | null,
	workspace_id: string | null,
	paired_device_id: string | null,
	vps_paired: boolean,
	koofr_configured: boolean,
	koofr_username: string | null,
	koofr_webdav_url: string | null,
};

export type SyncRunSummary = {
	vps_healthy: boolean,
	koofr_healthy: boolean,
	pushed: number,
	pulled: number,
	read_only: boolean,
	detail: string,
};

export type VaultStatus = VaultStatus_Serialize | VaultStatus_Deserialize;

export type VaultStatus_Deserialize = {
	sync_state: string,
	pending_outbox: number,
	last_sync_at?: number | null,
	last_snapshot_at?: number | null,
	last_backup_at?: number | null,
	vps_healthy: boolean,
	koofr_healthy: boolean,
	device_id: string,
	page_count: number,
	trash_count: number,
};

export type VaultStatus_Serialize = {
	sync_state: string,
	pending_outbox: number,
	last_sync_at: number | null,
	last_snapshot_at: number | null,
	last_backup_at: number | null,
	vps_healthy: boolean,
	koofr_healthy: boolean,
	device_id: string,
	page_count: number,
	trash_count: number,
};
