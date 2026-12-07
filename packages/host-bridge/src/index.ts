import type {
  AttachmentBlobMeta,
  AttachmentMeta,
  Backlink,
  BulkDeleteAlertView,
  DiffBlock,
  DocumentMeta_Serialize,
  FirstPaintCache,
  HealthResponse,
  KoofrCredentials,
  OutlineItem,
  PageEntry_Serialize,
  Revision,
  SearchHit_Serialize,
  SharedCaptureResult,
  SharedContentRequest_Deserialize,
  SyncConfigView,
  SyncRunSummary,
  VaultStatus_Serialize,
} from "../../bindings/src/generated/types";

import { createDomContextMenu } from "./memory";

export type PageEntry = PageEntry_Serialize;
export type DocumentMeta = DocumentMeta_Serialize;
export type SearchHit = SearchHit_Serialize;
export type VaultStatus = VaultStatus_Serialize;
export type {
  AttachmentBlobMeta,
  AttachmentMeta,
  Backlink,
  BulkDeleteAlertView,
  DiffBlock,
  FirstPaintCache,
  KoofrCredentials,
  OutlineItem,
  Revision,
  SharedCaptureResult,
  SharedContentRequest_Deserialize as SharedContentRequest,
  SyncConfigView,
  SyncRunSummary,
};

export interface HostBridge {
  invoke<T>(command: string, payload?: unknown): Promise<T>;
}

export type UpdateOrigin = "local" | "vps" | "koofr" | "import" | "restore";
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const ATTACHMENT_TOO_LARGE = "附件超过 50 MB 上限";

export type ClipboardMenuAction = "cut" | "copy" | "paste";

export type ContextMenuItem = {
  id: string;
  label: string;
  accelerator?: string;
  enabled?: boolean;
  checked?: boolean;
  separator?: boolean;
  clipboardAction?: ClipboardMenuAction;
  submenu?: ContextMenuItem[];
};

export type ShowContextMenu = (
  items: ContextMenuItem[],
  at: { x: number; y: number },
) => Promise<string | null>;

export const clipboardMenuItems = [
  {
    id: "cut",
    label: "剪切",
    accelerator: "CmdOrCtrl+X",
    clipboardAction: "cut",
  },
  {
    id: "copy",
    label: "复制",
    accelerator: "CmdOrCtrl+C",
    clipboardAction: "copy",
  },
  {
    id: "paste",
    label: "粘贴",
    accelerator: "CmdOrCtrl+V",
    clipboardAction: "paste",
  },
  { id: "selectAll", label: "全选", accelerator: "CmdOrCtrl+A" },
] satisfies ContextMenuItem[];

// Native edit menu items send their clipboard event directly to the focused
// control. DOM menus return the action for the caller to execute.
export async function chooseContextMenuAction(
  show: ShowContextMenu,
  items: ContextMenuItem[],
  at: { x: number; y: number },
  target: HTMLElement,
): Promise<string | null> {
  const completed = new Set<string>();
  const onClipboard = (event: Event) => {
    const item = items.find(
      ({ clipboardAction }) => clipboardAction === event.type,
    );
    if (item) completed.add(item.id);
  };
  const events = ["cut", "copy", "paste"] as const;
  for (const event of events) target.addEventListener(event, onClipboard, true);
  try {
    const selected = await show(items, at);
    return selected && !completed.has(selected) ? selected : null;
  } finally {
    for (const event of events)
      target.removeEventListener(event, onClipboard, true);
  }
}

export interface LyoHostBridge {
  showContextMenu: ShowContextMenu;
  defaultExportDir(): Promise<string>;
  exportMarkdown(
    docId: string | null,
    outputDir: string,
    includeChildren: boolean,
  ): Promise<MarkdownExportSummary>;
  exportPdf(
    docId: string,
    outputPath: string,
    theme: string,
  ): Promise<PdfExportSummary>;
  importMarkdown(
    sourcePath: string,
    parentId: string | null,
  ): Promise<ImportSummary>;
  importWolai(
    sourcePath: string,
    parentId: string | null,
  ): Promise<ImportSummary>;
  healthPing(): Promise<HealthResponse>;
  listPages(): Promise<PageEntry[]>;
  listTrash(): Promise<PageEntry[]>;
  listRecent(limit: number): Promise<PageEntry[]>;
  captureSharedContent(
    input: SharedContentRequest_Deserialize,
  ): Promise<SharedCaptureResult>;
  takePendingSharedCapture(): Promise<SharedCaptureResult | null>;
  createPage(parentId: string | null, title: string): Promise<string>;
  renamePage(docId: string, title: string): Promise<void>;
  setPageIcon(docId: string, icon: string | null): Promise<void>;
  movePage(
    docId: string,
    parentId: string | null,
    index: number,
  ): Promise<void>;
  togglePin(docId: string): Promise<boolean>;
  recordPageOpened(docId: string): Promise<void>;
  softDeletePage(docId: string, includeChildren: boolean): Promise<void>;
  restorePage(docId: string): Promise<void>;
  purgeExpiredTrash(retentionDays: number): Promise<string[]>;
  getDocumentMeta(docId: string): Promise<DocumentMeta>;
  loadDocumentSnapshotBytes(docId: string): Promise<Uint8Array>;
  applyDocumentUpdateBytes(
    docId: string,
    bytes: Uint8Array,
    batchId: string,
    origin: UpdateOrigin,
  ): Promise<boolean>;
  searchPages(query: string, limit: number): Promise<SearchHit[]>;
  listBacklinks(docId: string): Promise<Backlink[]>;
  extractOutline(docId: string): Promise<OutlineItem[]>;
  listRevisions(docId: string): Promise<Revision[]>;
  createRevision(docId: string, reason: string): Promise<string>;
  pruneRevisions(docId: string): Promise<number>;
  restoreRevision(docId: string, revisionId: string): Promise<string>;
  diffRevision(docId: string, revisionId: string): Promise<DiffBlock[]>;
  createLocalSnapshot(): Promise<void>;
  getVaultStatus(): Promise<VaultStatus>;
  uploadSnapshotToKoofr(credentials?: KoofrCredentials): Promise<void>;
  saveFirstPaintCache(cache: FirstPaintCache): Promise<void>;
  loadFirstPaintCache(): Promise<FirstPaintCache | null>;
  getDiagramSvg(cacheKey: string): Promise<string | null>;
  putDiagramSvg(cacheKey: string, engine: string, svg: string): Promise<void>;
  pruneDiagramCache(maxEntries: number): Promise<number>;
  putAttachment(
    name: string,
    mime: string,
    bytes: Uint8Array,
  ): Promise<AttachmentMeta>;
  readAttachment(sha256: string): Promise<Uint8Array>;
  getAttachmentMeta(sha256: string): Promise<AttachmentBlobMeta | null>;
  openAttachment(sha256: string, name: string): Promise<void>;
  downloadAttachment(sha256: string, name: string): Promise<string>;
  revealAttachment(sha256: string, name: string, path?: string): Promise<void>;
  getSyncConfig(): Promise<SyncConfigView>;
  pairVps(
    vpsUrl: string,
    pairingCode: string,
    deviceName: string,
  ): Promise<SyncConfigView>;
  saveKoofrSyncConfig(
    username: string,
    password: string,
    workspaceId: string,
    webdavUrl: string | null,
  ): Promise<SyncConfigView>;
  triggerSync(): Promise<SyncRunSummary>;
  listBulkDeleteAlerts(): Promise<BulkDeleteAlertView[]>;
  undoBulkDeleteAlert(alertId: string): Promise<void>;
  dismissBulkDeleteAlert(alertId: string): Promise<void>;
}

type AttachmentCommands = {
  attachmentPut(
    name: string,
    mime: string,
    dataBase64: string,
  ): Promise<AttachmentMeta>;
  attachmentRead(sha256: string): Promise<string>;
  attachmentMeta(sha256: string): Promise<AttachmentBlobMeta | null>;
  attachmentOpen(sha256: string, name: string): Promise<null>;
  attachmentDownload(sha256: string, name: string): Promise<string>;
  attachmentReveal(sha256: string, name: string): Promise<null>;
};

type StructuredCommand = Exclude<
  keyof LyoHostBridge,
  | "showContextMenu"
  | "loadDocumentSnapshotBytes"
  | "applyDocumentUpdateBytes"
  | "putAttachment"
  | "readAttachment"
  | "getAttachmentMeta"
  | "openAttachment"
  | "downloadAttachment"
  | "revealAttachment"
  | "uploadSnapshotToKoofr"
>;
type CommandBindings = AttachmentCommands & {
  uploadSnapshotToKoofr(credentials: KoofrCredentials | null): Promise<null>;
} & {
  [Name in StructuredCommand]: (
    ...args: Parameters<LyoHostBridge[Name]>
  ) => ReturnType<LyoHostBridge[Name]> extends Promise<void>
    ? Promise<null>
    : ReturnType<LyoHostBridge[Name]>;
};

type RawInvoke = <T>(
  name: string,
  args: Record<string, unknown> | Uint8Array,
  options?: { headers: Record<string, string> },
) => Promise<T>;

export class TauriHostBridge implements LyoHostBridge {
  constructor(
    private readonly bindings: CommandBindings,
    private readonly invoke: RawInvoke,
    readonly showContextMenu: ShowContextMenu = createDomContextMenu(),
  ) {}
  defaultExportDir() {
    return this.bindings.defaultExportDir();
  }
  exportMarkdown(
    docId: string | null,
    outputDir: string,
    includeChildren: boolean,
  ) {
    return this.bindings.exportMarkdown(docId, outputDir, includeChildren);
  }
  exportPdf(docId: string, outputPath: string, theme: string) {
    return this.bindings.exportPdf(docId, outputPath, theme);
  }
  importMarkdown(sourcePath: string, parentId: string | null) {
    return this.bindings.importMarkdown(sourcePath, parentId);
  }
  importWolai(sourcePath: string, parentId: string | null) {
    return this.bindings.importWolai(sourcePath, parentId);
  }
  healthPing() {
    return this.bindings.healthPing();
  }
  listPages() {
    return this.bindings.listPages();
  }
  listTrash() {
    return this.bindings.listTrash();
  }
  listRecent(limit: number) {
    return this.bindings.listRecent(limit);
  }
  captureSharedContent(input: SharedContentRequest_Deserialize) {
    return this.bindings.captureSharedContent(input);
  }

  takePendingSharedCapture() {
    return this.bindings.takePendingSharedCapture();
  }

  createPage(parentId: string | null, title: string) {
    return this.bindings.createPage(parentId, title);
  }
  async renamePage(docId: string, title: string) {
    await this.bindings.renamePage(docId, title);
  }
  async setPageIcon(docId: string, icon: string | null) {
    await this.bindings.setPageIcon(docId, icon);
  }
  async movePage(docId: string, parentId: string | null, index: number) {
    await this.bindings.movePage(docId, parentId, index);
  }
  togglePin(docId: string) {
    return this.bindings.togglePin(docId);
  }
  async recordPageOpened(docId: string) {
    await this.bindings.recordPageOpened(docId);
  }
  async softDeletePage(docId: string, includeChildren = false) {
    await this.bindings.softDeletePage(docId, includeChildren);
  }
  async restorePage(docId: string) {
    await this.bindings.restorePage(docId);
  }
  purgeExpiredTrash(retentionDays: number) {
    return this.bindings.purgeExpiredTrash(retentionDays);
  }
  getDocumentMeta(docId: string) {
    return this.bindings.getDocumentMeta(docId);
  }
  searchPages(query: string, limit: number) {
    return this.bindings.searchPages(query, limit);
  }
  listBacklinks(docId: string) {
    return this.bindings.listBacklinks(docId);
  }
  extractOutline(docId: string) {
    return this.bindings.extractOutline(docId);
  }
  listRevisions(docId: string) {
    return this.bindings.listRevisions(docId);
  }
  createRevision(docId: string, reason: string) {
    return this.bindings.createRevision(docId, reason);
  }
  pruneRevisions(docId: string) {
    return this.bindings.pruneRevisions(docId);
  }
  restoreRevision(docId: string, revisionId: string) {
    return this.bindings.restoreRevision(docId, revisionId);
  }
  diffRevision(docId: string, revisionId: string) {
    return this.bindings.diffRevision(docId, revisionId);
  }
  async createLocalSnapshot() {
    await this.bindings.createLocalSnapshot();
  }
  getVaultStatus() {
    return this.bindings.getVaultStatus();
  }
  async uploadSnapshotToKoofr(credentials?: KoofrCredentials) {
    await this.bindings.uploadSnapshotToKoofr(credentials ?? null);
  }
  async saveFirstPaintCache(cache: FirstPaintCache) {
    await this.bindings.saveFirstPaintCache(cache);
  }
  loadFirstPaintCache() {
    return this.bindings.loadFirstPaintCache();
  }
  getDiagramSvg(cacheKey: string) {
    return this.bindings.getDiagramSvg(cacheKey);
  }
  async putDiagramSvg(cacheKey: string, engine: string, svg: string) {
    await this.bindings.putDiagramSvg(cacheKey, engine, svg);
  }
  pruneDiagramCache(maxEntries: number) {
    return this.bindings.pruneDiagramCache(maxEntries);
  }
  async putAttachment(name: string, mime: string, bytes: Uint8Array) {
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error(ATTACHMENT_TOO_LARGE);
    }
    // Each non-final chunk encodes without padding.
    const chunkSize = 3 * 8192;
    const parts: string[] = [];
    for (let start = 0; start < bytes.length; start += chunkSize) {
      parts.push(
        btoa(String.fromCharCode(...bytes.subarray(start, start + chunkSize))),
      );
    }
    return this.bindings.attachmentPut(name, mime, parts.join(""));
  }
  async readAttachment(sha256: string) {
    const binary = atob(await this.bindings.attachmentRead(sha256));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++)
      bytes[index] = binary.charCodeAt(index);
    return bytes;
  }
  getAttachmentMeta(sha256: string) {
    return this.bindings.attachmentMeta(sha256);
  }
  async openAttachment(sha256: string, name: string) {
    await this.bindings.attachmentOpen(sha256, name);
  }
  downloadAttachment(sha256: string, name: string) {
    return this.bindings.attachmentDownload(sha256, name);
  }
  async revealAttachment(sha256: string, name: string, path?: string) {
    if (path === undefined) await this.bindings.attachmentReveal(sha256, name);
    else await this.bindings.attachmentReveal("", path);
  }
  getSyncConfig() {
    return this.bindings.getSyncConfig();
  }
  pairVps(vpsUrl: string, pairingCode: string, deviceName: string) {
    return this.bindings.pairVps(vpsUrl, pairingCode, deviceName);
  }
  saveKoofrSyncConfig(
    username: string,
    password: string,
    workspaceId: string,
    webdavUrl: string | null,
  ) {
    return this.bindings.saveKoofrSyncConfig(
      username,
      password,
      workspaceId,
      webdavUrl,
    );
  }
  triggerSync() {
    return this.bindings.triggerSync();
  }
  listBulkDeleteAlerts() {
    return this.bindings.listBulkDeleteAlerts();
  }
  async undoBulkDeleteAlert(alertId: string) {
    await this.bindings.undoBulkDeleteAlert(alertId);
  }
  async dismissBulkDeleteAlert(alertId: string) {
    await this.bindings.dismissBulkDeleteAlert(alertId);
  }
  async loadDocumentSnapshotBytes(docId: string) {
    const bytes = await this.invoke<ArrayBuffer>(
      "load_document_snapshot_bytes",
      { docId },
    );
    return new Uint8Array(bytes);
  }
  async applyDocumentUpdateBytes(
    docId: string,
    bytes: Uint8Array,
    batchId: string,
    origin: UpdateOrigin,
  ): Promise<boolean> {
    return this.invoke<boolean>("apply_document_update_bytes", bytes, {
      headers: { "x-doc-id": docId, "x-batch-id": batchId, "x-origin": origin },
    });
  }
}
export { InMemoryHostBridge } from "./memory";

export type MarkdownExportSummary = {
  exported_pages: number;
  exported_assets: number;
  output_files: string[];
};
export type PdfExportSummary = {
  output_path: string;
  bytes_written: number;
  elapsed_ms: number;
  embedded_diagrams: number;
  embedded_images: number;
};
export type ImportSummary = {
  imported_pages: number;
  created_doc_ids: string[];
  imported_blobs: number;
  skipped_files: string[];
  warnings: string[];
};
