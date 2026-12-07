import type {
  Backlink,
  BulkDeleteAlertView,
  DiffBlock,
  FirstPaintCache,
  KoofrCredentials,
  LyoHostBridge,
  OutlineItem,
  PageEntry,
  Revision,
  SearchHit,
  SharedCaptureResult,
  SharedContentRequest,
  ShowContextMenu,
  SyncConfigView,
  SyncRunSummary,
  UpdateOrigin,
  VaultStatus,
} from "./index";
import { ATTACHMENT_TOO_LARGE, MAX_ATTACHMENT_BYTES } from "./index";

type Frontier = { peer: `${number}`; counter: number };

interface DocumentReplica {
  export(options: { mode: "snapshot" }): Uint8Array;
  import(bytes: Uint8Array): unknown;
  toJSON(): unknown;
  getMap(name: string): unknown;
  frontiers(): Frontier[];
  revertTo(frontiers: Frontier[]): void;
  oplogVersion(): { encode(): Uint8Array };
}

type StoredPage = {
  entry: PageEntry;
  bytes: Uint8Array;
  revisions: Array<{ info: Revision; bytes: Uint8Array }>;
};

type JsonObject = Record<string, unknown>;
function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function children(value: unknown): unknown[] {
  const items = object(value)?.children ?? object(value)?.content;
  return Array.isArray(items) ? items : [];
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  const text = object(value)?.text;
  return typeof text === "string" ? text : children(value).map(textOf).join("");
}

function project(document: DocumentReplica) {
  const roots = object(document.toJSON());
  const blocks = children(roots?.doc);
  const legacy = roots?.content ?? roots?.text;
  const lines =
    typeof legacy === "string" ? legacy.split(/\r?\n/) : blocks.map(textOf);
  return { blocks, lines: lines.filter(Boolean), text: lines.join("\n") };
}

function diff(before: string[], after: string[]): DiffBlock[] {
  let previous = 0;
  const result: DiffBlock[] = [];
  for (const text of after) {
    const index = before.indexOf(text, previous);
    if (index < 0) {
      result.push({ kind: "added", text });
      continue;
    }
    for (const removed of before.slice(previous, index))
      result.push({ kind: "removed", text: removed });
    result.push({ kind: "unchanged", text });
    previous = index + 1;
  }
  for (const text of before.slice(previous))
    result.push({ kind: "removed", text });
  return result;
}

export function createDomContextMenu(): ShowContextMenu {
  let dismissContextMenu: (() => void) | undefined;

  return (items, at) => {
    dismissContextMenu?.();
    if (!items.length || typeof document === "undefined")
      return Promise.resolve(null);

    const previousFocus = document.activeElement;
    const workspace = document.querySelector(".lyo-workspace");
    const layer = document.createElement("div");
    layer.className = "lyo-context-layer";
    // A native dialog has its own top layer.
    (
      workspace?.querySelector("dialog[open]") ??
      workspace ??
      document.body
    ).append(layer);

    return new Promise((resolve) => {
      const finish = (id: string | null, restore = true) => {
        const hadFocus = layer.contains(document.activeElement);
        layer.remove();
        document.removeEventListener("pointerdown", outside, true);
        window.removeEventListener("blur", dismiss);
        dismissContextMenu = undefined;
        if (restore && hadFocus && previousFocus instanceof HTMLElement)
          previousFocus.focus({ preventScroll: true });
        resolve(id);
      };
      const dismiss = () => finish(null);
      const outside = (event: PointerEvent) => {
        if (event.target instanceof Node && !layer.contains(event.target))
          finish(null, false);
      };
      dismissContextMenu = dismiss;
      document.addEventListener("pointerdown", outside, true);
      window.addEventListener("blur", dismiss);

      const open = (
        entries: typeof items,
        point: typeof at,
        parent?: HTMLButtonElement,
      ) => {
        const menu = document.createElement("div");
        menu.className = "lyo-context-menu lyo-scroll";
        menu.setAttribute("role", "menu");
        menu.setAttribute("aria-label", parent?.textContent ?? "右键菜单");
        menu.tabIndex = -1;
        const priorMenu = parent?.closest(".lyo-context-menu");
        const closeChildren = () => {
          while (layer.lastElementChild !== menu)
            layer.lastElementChild?.remove();
          for (const expanded of menu.querySelectorAll(
            '[aria-expanded="true"]',
          ))
            expanded.setAttribute("aria-expanded", "false");
        };
        for (const item of entries) {
          if (item.separator) {
            const separator = document.createElement("div");
            separator.setAttribute("role", "separator");
            separator.className = "lyo-menu-separator";
            menu.append(separator);
            continue;
          }
          const button = document.createElement("button");
          button.type = "button";
          button.tabIndex = -1;
          button.disabled = item.enabled === false;
          button.setAttribute(
            "role",
            item.checked === undefined ? "menuitem" : "menuitemcheckbox",
          );
          if (item.checked !== undefined)
            button.setAttribute("aria-checked", String(item.checked));
          button.textContent = item.checked ? `✓ ${item.label}` : item.label;
          if (item.submenu) {
            button.setAttribute("aria-haspopup", "menu");
            button.setAttribute("aria-expanded", "false");
            const arrow = document.createElement("span");
            arrow.textContent = "›";
            arrow.setAttribute("aria-hidden", "true");
            button.append(arrow);
          }
          button.addEventListener("click", () => {
            if (item.submenu?.length) {
              const expanded = button.getAttribute("aria-expanded") === "true";
              closeChildren();
              if (expanded) return;
              button.setAttribute("aria-expanded", "true");
              const rect = button.getBoundingClientRect();
              open(item.submenu, { x: rect.right, y: rect.top }, button);
            } else finish(item.id);
          });
          menu.append(button);
        }
        menu.addEventListener("keydown", (event) => {
          if (event.key === "Escape" || event.key === "Tab") {
            event.preventDefault();
            event.stopPropagation();
            dismiss();
            return;
          }
          if (event.key === "ArrowLeft" && parent && priorMenu) {
            event.preventDefault();
            closeChildren();
            menu.remove();
            parent.setAttribute("aria-expanded", "false");
            parent.focus();
            return;
          }
          const buttons = Array.from(
            menu.querySelectorAll<HTMLButtonElement>("button:enabled"),
          );
          const focused = buttons.indexOf(
            document.activeElement as HTMLButtonElement,
          );
          if (
            event.key === "ArrowRight" &&
            buttons[focused]?.hasAttribute("aria-haspopup")
          ) {
            event.preventDefault();
            buttons[focused].click();
            return;
          }
          const last = buttons.length - 1;
          const next = {
            ArrowDown: focused === last ? 0 : focused + 1,
            ArrowUp: focused <= 0 ? last : focused - 1,
            Home: 0,
            End: last,
          }[event.key];
          if (next !== undefined) {
            event.preventDefault();
            buttons[next]?.focus();
          }
        });
        layer.append(menu);
        const width = menu.offsetWidth;
        const height = menu.offsetHeight;
        const anchor = parent?.getBoundingClientRect();
        const x =
          anchor && point.x + width > window.innerWidth
            ? anchor.left - width
            : point.x;
        menu.style.left = `${Math.max(0, Math.min(x, window.innerWidth - width))}px`;
        menu.style.top = `${Math.max(0, Math.min(point.y, window.innerHeight - height))}px`;
        (
          menu.querySelector<HTMLButtonElement>("button:enabled") ?? menu
        ).focus();
      };

      open(items, at);
    });
  };
}

export class InMemoryHostBridge implements LyoHostBridge {
  private readonly pages = new Map<string, StoredPage>();
  private readonly attachments = new Map<
    string,
    { bytes: Uint8Array; name: string; mime: string }
  >();
  readonly openedAttachments: Array<{ sha256: string; name: string }> = [];
  readonly downloadedAttachments: Array<{
    sha256: string;
    name: string;
    path: string;
  }> = [];
  readonly revealedAttachments: Array<{
    sha256: string;
    name: string;
    path?: string;
  }> = [];
  private readonly diagramCache = new Map<
    string,
    { svg: string; lastUsedAt: number }
  >();
  private diagramAccess = 0;
  private readonly order: string[] = [];
  private readonly batches = new Set<string>();
  private readonly deviceId = crypto.randomUUID();
  private pending = 0;
  private cache: FirstPaintCache | null = null;
  private snapshotAt: number | null = null;
  private backupAt: number | null = null;
  private syncConfig: SyncConfigView = {
    vps_url: null,
    workspace_id: null,
    paired_device_id: null,
    vps_paired: false,
    koofr_configured: false,
    koofr_username: null,
    koofr_webdav_url: null,
  };
  private readonly bulkAlerts: BulkDeleteAlertView[] = [];

  constructor(
    private readonly createReplica: () => DocumentReplica,
    private readonly clock: () => number = Date.now,
    private readonly encodeCapture?: (ast: unknown) => Uint8Array,
  ) {}

  readonly showContextMenu = createDomContextMenu();

  async defaultExportDir() {
    return "~/Documents";
  }
  async exportMarkdown(
    _docId: string | null,
    _outputDir: string,
    _includeChildren: boolean,
  ) {
    return { exported_pages: 0, exported_assets: 0, output_files: [] };
  }
  async exportPdf(_docId: string, outputPath: string, _theme: string) {
    return {
      output_path: outputPath,
      bytes_written: 0,
      elapsed_ms: 0,
      embedded_diagrams: 0,
      embedded_images: 0,
    };
  }
  async importMarkdown(_sourcePath: string, _parentId: string | null) {
    return {
      imported_pages: 0,
      created_doc_ids: [],
      imported_blobs: 0,
      skipped_files: [],
      warnings: [],
    };
  }

  async importWolai(sourcePath: string, parentId: string | null) {
    return this.importMarkdown(sourcePath, parentId);
  }

  async healthPing() {
    return { ok: true };
  }

  async getSyncConfig() {
    return this.syncConfig;
  }
  async pairVps(vpsUrl: string, _pairingCode: string, _deviceName: string) {
    this.syncConfig = {
      ...this.syncConfig,
      vps_url: vpsUrl,
      workspace_id: this.syncConfig.workspace_id ?? "memory-workspace",
      paired_device_id: this.syncConfig.paired_device_id ?? this.deviceId,
      vps_paired: true,
    };
    return this.syncConfig;
  }
  async saveKoofrSyncConfig(
    _username: string,
    _password: string,
    _workspaceId: string,
    webdavUrl?: string | null,
  ) {
    this.syncConfig = {
      ...this.syncConfig,
      koofr_configured: true,
      koofr_username: _username,
      koofr_webdav_url: webdavUrl ?? null,
    };
    return this.syncConfig;
  }
  async triggerSync(): Promise<SyncRunSummary> {
    return {
      vps_healthy: this.syncConfig.vps_paired,
      koofr_healthy: this.syncConfig.koofr_configured,
      pushed: 0,
      pulled: 0,
      read_only: false,
      detail: "同步完成",
    };
  }
  async listBulkDeleteAlerts() {
    return this.bulkAlerts;
  }
  async undoBulkDeleteAlert(_alertId: string) {}
  async dismissBulkDeleteAlert(alertId: string) {
    const alert = this.bulkAlerts.find((item) => item.alert_id === alertId);
    if (alert) alert.dismissed = true;
  }

  async getDiagramSvg(cacheKey: string) {
    const cached = this.diagramCache.get(cacheKey);
    if (!cached) return null;
    cached.lastUsedAt = ++this.diagramAccess;
    return cached.svg;
  }

  async putDiagramSvg(cacheKey: string, _engine: string, svg: string) {
    this.diagramCache.set(cacheKey, { svg, lastUsedAt: ++this.diagramAccess });
  }

  async pruneDiagramCache(maxEntries: number) {
    const oldest = [...this.diagramCache].sort(
      ([, left], [, right]) => left.lastUsedAt - right.lastUsedAt,
    );
    const count = Math.max(0, oldest.length - maxEntries);
    for (const [key] of oldest.slice(0, count)) this.diagramCache.delete(key);
    return count;
  }

  private async prepareAttachment(
    name: string,
    mime: string,
    bytes: Uint8Array,
  ) {
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error(ATTACHMENT_TOO_LARGE);
    }
    const copy = new Uint8Array(bytes);
    const digest = await crypto.subtle.digest("SHA-256", copy);
    const sha256 = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const filename =
      name
        .replace(/[\\/<>:"|?*\p{Cc}]/gu, "")
        .trim()
        .replace(/[.\s]+$/u, "") || "attachment";
    const type = mime.trim() ? mime : "application/octet-stream";
    return {
      sha256,
      name: filename,
      mime: type,
      size: copy.byteLength,
      bytes: copy,
    };
  }

  async putAttachment(name: string, mime: string, bytes: Uint8Array) {
    const {
      sha256,
      bytes: copy,
      ...meta
    } = await this.prepareAttachment(name, mime, bytes);
    this.attachments.set(sha256, {
      bytes: copy,
      name: meta.name,
      mime: meta.mime,
    });
    return { sha256, ...meta };
  }

  async readAttachment(sha256: string) {
    if (!/^[0-9a-f]{64}$/i.test(sha256))
      throw new Error("附件 SHA-256 标识无效");
    const attachment = this.attachments.get(sha256.toLowerCase());
    if (!attachment) throw new Error("无法读取本机附件");
    return new Uint8Array(attachment.bytes);
  }

  async getAttachmentMeta(sha256: string) {
    const attachment = this.attachments.get(sha256);
    return attachment
      ? { sha256, mime: attachment.mime, size: attachment.bytes.byteLength }
      : null;
  }

  async openAttachment(sha256: string, name: string) {
    if (!this.attachments.has(sha256)) throw new Error("无法读取本机附件");
    this.openedAttachments.push({ sha256, name });
  }

  async downloadAttachment(sha256: string, name: string) {
    if (!this.attachments.has(sha256)) throw new Error("无法读取本机附件");
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : "";
    let path = `/Downloads/${name}`;
    for (
      let suffix = 1;
      this.downloadedAttachments.some((item) => item.path === path);
      suffix++
    ) {
      path = `/Downloads/${stem} (${suffix})${extension}`;
    }
    this.downloadedAttachments.push({ sha256, name, path });
    return path;
  }

  async revealAttachment(sha256: string, name: string, path?: string) {
    const exists =
      path === undefined
        ? this.attachments.has(sha256)
        : this.downloadedAttachments.some((item) => item.path === path);
    if (!exists) throw new Error("无法读取本机附件");
    this.revealedAttachments.push({
      sha256,
      name,
      ...(path === undefined ? {} : { path }),
    });
  }

  async listPages() {
    return this.entries().filter((page) => page.deleted_at === null);
  }

  async listTrash() {
    return this.entries()
      .filter((page) => page.deleted_at !== null)
      .sort((a, b) => (a.deleted_at ?? Infinity) - (b.deleted_at ?? Infinity));
  }

  async listRecent(limit: number) {
    return (await this.listPages())
      .filter((page) => page.opened_at !== null)
      .sort((left, right) => (right.opened_at ?? 0) - (left.opened_at ?? 0))
      .slice(0, limit);
  }

  private readonly pendingShares: SharedContentRequest[] = [];
  private pendingShareCapture:
    | ReturnType<InMemoryHostBridge["captureSharedContent"]>
    | undefined;

  enqueuePendingSharedCapture(input: SharedContentRequest) {
    this.pendingShares.push(structuredClone(input));
  }

  async takePendingSharedCapture(): Promise<SharedCaptureResult | null> {
    if (this.pendingShareCapture) {
      await this.pendingShareCapture;
      return this.takePendingSharedCapture();
    }
    const share = this.pendingShares.shift();
    if (!share) return null;
    const capture = this.captureSharedContent(share);
    this.pendingShareCapture = capture;
    try {
      return await capture;
    } finally {
      this.pendingShareCapture = undefined;
    }
  }

  async captureSharedContent(input: SharedContentRequest) {
    const text = input.text?.trim() ? input.text : undefined;
    const url = input.url?.trim();
    if (!text && !url && !input.attachments.length)
      throw new Error("分享内容为空");
    for (const attachment of input.attachments) {
      if (
        attachment.data_base64.length >
        Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4
      )
        throw new Error(ATTACHMENT_TOO_LARGE);
      if (attachment.mime.includes("\0")) throw new Error("附件类型无效");
    }
    const attachments = await Promise.all(
      input.attachments.map((attachment) =>
        this.prepareAttachment(
          attachment.name,
          attachment.mime.trim(),
          Uint8Array.from(atob(attachment.data_base64), (value) =>
            value.charCodeAt(0),
          ),
        ),
      ),
    );

    const rawTitle =
      input.title?.trim() ||
      text?.split(/\r?\n/u).find((line) => line.trim()) ||
      url ||
      input.attachments[0]?.name ||
      "速记";
    const title = Array.from(rawTitle).slice(0, 120).join("");
    if (title.includes("\0")) throw new Error("标题无效");
    const blocks: JsonObject[] = [];
    if (text) {
      blocks.push(
        ...text.split(/\r?\n/u).map((line) => ({
          type: "paragraph",
          content: line ? [{ type: "text", text: line }] : [],
        })),
      );
    }
    if (url) {
      blocks.push({
        type: "paragraph",
        content: [
          {
            type: "text",
            text: url,
            marks: [{ type: "link", attrs: { href: url, title: null } }],
          },
        ],
      });
    }
    for (const { sha256, name, mime, size } of attachments) {
      blocks.push(
        mime.toLowerCase().startsWith("image/")
          ? { type: "image", attrs: { src: `cas:${sha256}`, alt: name } }
          : {
              type: "file_attachment",
              attrs: { id: sha256, name, mime, size },
            },
      );
    }
    if (!this.encodeCapture) throw new Error("速记文档编码器不可用");
    const snapshot = this.encodeCapture({ type: "doc", content: blocks });
    const existing = [...this.pages.values()].find(
      ({ entry }) =>
        entry.parent_id === null &&
        entry.deleted_at === null &&
        entry.title === "收集箱",
    );
    const inboxId = existing?.entry.doc_id ?? this.insertPage(null, "收集箱");
    const docId = this.insertPage(inboxId, title, snapshot);
    for (const attachment of attachments)
      this.attachments.set(attachment.sha256, attachment);
    return {
      inbox_id: inboxId,
      doc_id: docId,
      title,
      imported_blobs: new Set(attachments.map(({ sha256 }) => sha256)).size,
    };
  }

  async createPage(parentId: string | null, title: string) {
    this.requireParent(parentId);
    return this.insertPage(parentId, title);
  }

  private insertPage(
    parentId: string | null,
    title: string,
    bytes = this.createReplica().export({ mode: "snapshot" }),
  ) {
    const id = crypto.randomUUID();
    this.pages.set(id, {
      bytes,
      revisions: [],
      entry: {
        node_id: id,
        doc_id: id,
        parent_id: parentId,
        title,
        icon: null,
        pinned: false,
        deleted_at: null,
        edited_after_delete: false,
        opened_at: null,
        updated_at: this.clock(),
      },
    });
    this.order.push(id);
    this.pending += 2;
    return id;
  }

  async renamePage(docId: string, title: string) {
    this.change(docId, { title });
  }
  async setPageIcon(docId: string, icon: string | null) {
    this.change(docId, { icon });
  }

  async movePage(docId: string, parentId: string | null, index: number) {
    this.requireParent(parentId);
    for (
      let ancestor = parentId;
      ancestor;
      ancestor = this.page(ancestor).entry.parent_id
    ) {
      if (ancestor === docId) throw new Error("页面不能移动到其下级");
    }
    this.moveEntry(docId, parentId, index);
  }

  private moveEntry(docId: string, parentId: string | null, index: number) {
    const siblings = this.entries().filter(
      (page) => page.parent_id === parentId && page.doc_id !== docId,
    );
    const next = siblings[index];
    const previous = siblings.at(-1);
    this.change(docId, { parent_id: parentId });
    this.order.splice(this.order.indexOf(docId), 1);
    const offset = next
      ? this.order.indexOf(next.doc_id)
      : previous
        ? this.order.indexOf(previous.doc_id) + 1
        : this.order.length;
    this.order.splice(offset, 0, docId);
  }

  async togglePin(docId: string) {
    const pinned = !this.page(docId).entry.pinned;
    this.change(docId, { pinned });
    return pinned;
  }

  async recordPageOpened(docId: string) {
    this.page(docId).entry.opened_at = this.clock();
  }

  async softDeletePage(docId: string, includeChildren = false) {
    const target = this.page(docId).entry;
    if (target.deleted_at !== null) return;
    const entries = this.entries();
    const timestamps = new Set(entries.map((page) => page.deleted_at));
    let deletedAt = Math.max(1, this.clock());
    while (timestamps.has(deletedAt)) deletedAt++;

    if (!includeChildren) {
      const siblings = entries.filter(
        (page) => page.parent_id === target.parent_id,
      );
      let index = siblings.findIndex((page) => page.doc_id === docId) + 1;
      for (const child of entries.filter((page) => page.parent_id === docId)) {
        this.moveEntry(child.doc_id, target.parent_id, index++);
      }
    }

    for (const entry of entries) {
      if (
        entry.deleted_at === null &&
        (entry.doc_id === docId ||
          (includeChildren && this.isDescendant(entry, docId)))
      ) {
        this.change(entry.doc_id, {
          deleted_at: deletedAt,
          edited_after_delete: false,
        });
      }
    }
  }

  async restorePage(docId: string) {
    const deletedAt = this.page(docId).entry.deleted_at;
    if (deletedAt === null) return;
    const restored = this.entries().filter(
      (page) =>
        page.deleted_at === deletedAt &&
        (page.doc_id === docId || this.isDescendant(page, docId)),
    );
    for (const page of restored) {
      this.change(page.doc_id, {
        deleted_at: null,
        edited_after_delete: false,
      });
    }
    for (const page of restored) {
      this.reparentToLiveAncestor(page);
    }
  }

  async purgeExpiredTrash(retentionDays: number) {
    const cutoff = this.clock() - retentionDays * 86400000;
    const removed = (await this.listTrash()).filter(
      (page) => (page.deleted_at ?? Infinity) <= cutoff,
    );
    const removedIds = new Set(removed.map((page) => page.doc_id));
    for (const page of this.entries()) {
      if (
        page.parent_id &&
        removedIds.has(page.parent_id) &&
        !removedIds.has(page.doc_id)
      ) {
        this.reparentToLiveAncestor(page);
      }
    }
    for (const { doc_id } of removed) {
      this.pages.delete(doc_id);
      this.order.splice(this.order.indexOf(doc_id), 1);
    }
    if (removed.length) this.pending += 2;
    return removed.map((page) => page.doc_id);
  }

  private isDescendant(page: PageEntry, ancestorId: string) {
    for (let id = page.parent_id; id; id = this.page(id).entry.parent_id) {
      if (id === ancestorId) return true;
    }
    return false;
  }

  private reparentToLiveAncestor(page: PageEntry) {
    let parent = page.parent_id;
    while (parent && this.page(parent).entry.deleted_at !== null) {
      parent = this.page(parent).entry.parent_id;
    }
    if (parent !== page.parent_id) {
      const count = this.entries().filter(
        (entry) => entry.parent_id === parent,
      ).length;
      this.moveEntry(page.doc_id, parent, count);
    }
  }

  async getDocumentMeta(docId: string) {
    const page = this.page(docId);
    return {
      doc_id: docId,
      title: page.entry.title,
      icon: page.entry.icon,
      schema_version: 1,
      read_only: false,
      plain_text: project(this.replica(page.bytes)).text,
    };
  }

  async loadDocumentSnapshotBytes(docId: string) {
    return this.page(docId).bytes.slice();
  }

  async applyDocumentUpdateBytes(
    docId: string,
    bytes: Uint8Array,
    batchId: string,
    _origin: UpdateOrigin,
  ): Promise<boolean> {
    const page = this.page(docId);
    const key = JSON.stringify([docId, batchId]);
    if (this.batches.has(key)) return false;
    const replica = this.replica(page.bytes);
    // Match the Rust vault: an update counts as a change when it adds ops to
    // the op log, so a replayed or empty update reports false. Comparing the
    // version vectors avoids rebuilding and serializing the document twice.
    const before = replica.oplogVersion().encode();
    replica.import(bytes);
    const after = replica.oplogVersion().encode();
    page.bytes = replica.export({ mode: "snapshot" });
    this.batches.add(key);
    this.change(docId, { edited_after_delete: page.entry.deleted_at !== null });
    return (
      before.length !== after.length ||
      before.some((value, index) => value !== after[index])
    );
  }

  async searchPages(query: string, limit: number) {
    const term = query.trim().toLowerCase();
    if (!term) return [];
    const matches: SearchHit[] = [];
    for (const page of await this.listPages()) {
      const body = project(this.replica(this.page(page.doc_id).bytes)).text;
      const titleMatch = page.title.toLowerCase().includes(term);
      const start = body.toLowerCase().indexOf(term);
      if (!titleMatch && start < 0) continue;
      const source = start >= 0 ? body : page.title;
      const offset =
        start >= 0 ? start : page.title.toLowerCase().indexOf(term);
      const snippet =
        source.slice(Math.max(0, offset - 35), offset) +
        "<b>" +
        source.slice(offset, offset + term.length) +
        "</b>" +
        source.slice(offset + term.length, offset + term.length + 65);
      matches.push({
        doc_id: page.doc_id,
        title: page.title,
        snippet,
        score: (titleMatch ? 5 : 0) + (start >= 0 ? 1 : 0),
        opened_at: page.opened_at,
        deleted_at: null,
      });
    }
    return matches
      .sort(
        (left, right) =>
          (right.score ?? 0) - (left.score ?? 0) ||
          (right.opened_at ?? 0) - (left.opened_at ?? 0),
      )
      .slice(0, limit);
  }

  async listBacklinks(docId: string) {
    const links: Backlink[] = [];
    for (const source of await this.listPages()) {
      const document = this.replica(this.page(source.doc_id).bytes);
      const { blocks, lines } = project(document);
      const matchingText = lines.find((line) =>
        [...line.matchAll(/\[\[([^\]#|]+)/g)].some(
          (match) => match[1] === docId,
        ),
      );
      const matchingBlock = blocks.find((block) => mentions(block, docId));
      const mark = mentionFromContainer(document.getMap("doc"), docId);
      const snippet =
        matchingText ?? (matchingBlock ? textOf(matchingBlock) : mark?.text);
      if (snippet !== undefined)
        links.push({
          source_doc_id: source.doc_id,
          source_title: source.title,
          anchor: mark?.anchor ?? docId,
          context: snippet,
          snippet,
        });
    }
    return links;
  }

  async extractOutline(docId: string) {
    const { blocks, lines } = project(this.replica(this.page(docId).bytes));
    const result: OutlineItem[] = [];
    const add = (level: number, title: string) => {
      if (level >= 1 && level <= 4 && title)
        result.push({ level, title, anchor_id: `heading-${result.length}` });
    };
    function visit(block: unknown) {
      const node = object(block);
      if (node?.nodeName === "heading")
        add(Number(object(node.attributes)?.level ?? 1), textOf(block));
      for (const child of children(block)) visit(child);
    }
    for (const block of blocks) visit(block);
    if (!blocks.length) {
      for (const line of lines) {
        const heading = /^(#{1,4})\s+(.+)$/.exec(line);
        if (heading?.[1] && heading[2]) add(heading[1].length, heading[2]);
      }
    }
    return result;
  }

  async listRevisions(docId: string) {
    return this.page(docId)
      .revisions.slice(0, 200)
      .map(({ info }) => ({ ...info }));
  }

  private pruneStoredRevisions(page: StoredPage) {
    const hourly = new Set<number>();
    const daily = new Set<number>();
    page.revisions = page.revisions.filter(({ info }) => {
      if (info.reason === "manual" || info.reason.startsWith("pre_"))
        return true;
      const age = this.clock() - info.created_at;
      if (age > 90 * 86400000) return false;
      const bucket =
        age <= 48 * 3600000
          ? Math.floor(info.created_at / 3600000)
          : Math.floor(info.created_at / 86400000);
      const buckets = age <= 48 * 3600000 ? hourly : daily;
      if (buckets.has(bucket)) return false;
      buckets.add(bucket);
      return true;
    });
  }

  async pruneRevisions(docId: string) {
    const page = this.page(docId);
    const before = page.revisions.length;
    this.pruneStoredRevisions(page);
    return before - page.revisions.length;
  }

  async createRevision(docId: string, reason: string) {
    const page = this.page(docId);
    const revId = crypto.randomUUID();
    page.revisions.unshift({
      bytes: page.bytes.slice(),
      info: {
        rev_id: revId,
        doc_id: docId,
        reason,
        title: page.entry.title,
        created_at: this.clock(),
      },
    });
    return revId;
  }

  async restoreRevision(docId: string, revisionId: string) {
    const current = this.replica(this.page(docId).bytes);
    current.revertTo(
      this.replica(this.revision(docId, revisionId).bytes).frontiers(),
    );
    await this.createRevision(docId, "pre_restore");
    const batchId = crypto.randomUUID();
    await this.applyDocumentUpdateBytes(
      docId,
      current.export({ mode: "snapshot" }),
      batchId,
      "restore",
    );
    return batchId;
  }

  async diffRevision(docId: string, revisionId: string) {
    const previous = this.revision(docId, revisionId).bytes;
    return diff(
      project(this.replica(previous)).lines,
      project(this.replica(this.page(docId).bytes)).lines,
    );
  }

  async createLocalSnapshot() {
    this.snapshotAt = this.clock();
  }

  async getVaultStatus(): Promise<VaultStatus> {
    return {
      sync_state: this.pending ? "pending" : "synced",
      pending_outbox: this.pending,
      last_sync_at: null,
      last_snapshot_at: this.snapshotAt,
      last_backup_at: this.backupAt,
      vps_healthy: false,
      koofr_healthy: this.backupAt !== null,
      device_id: this.deviceId,
      page_count: this.pages.size,
      trash_count: (await this.listTrash()).length,
    };
  }

  async uploadSnapshotToKoofr(credentials?: KoofrCredentials) {
    if (!credentials && !this.syncConfig.koofr_configured)
      throw new Error("请先在 Koofr 容灾备份中保存凭据");
    if (credentials && (!credentials.username.trim() || !credentials.password))
      throw new Error("请输入 Koofr 用户名和应用密码");
    if (this.snapshotAt === null) throw new Error("请先创建本地快照");
    this.backupAt = this.clock();
  }

  async saveFirstPaintCache(cache: FirstPaintCache) {
    this.cache = { ...cache };
  }
  async loadFirstPaintCache() {
    return this.cache ? { ...this.cache } : null;
  }

  private entries() {
    return this.order.map((id) => ({ ...this.page(id).entry }));
  }
  private page(id: string) {
    const page = this.pages.get(id);
    if (!page) throw new Error("页面不存在");
    return page;
  }
  private revision(docId: string, revisionId: string) {
    const revision = this.page(docId).revisions.find(
      ({ info }) => info.rev_id === revisionId,
    );
    if (!revision) throw new Error("版本不存在");
    return revision;
  }
  private requireParent(parentId: string | null) {
    if (parentId && this.page(parentId).entry.deleted_at !== null)
      throw new Error("上级页面在回收站");
  }
  private change(id: string, changes: Partial<PageEntry>) {
    Object.assign(this.page(id).entry, changes, { updated_at: this.clock() });
    this.pending += 2;
  }
  private replica(bytes: Uint8Array) {
    const replica = this.createReplica();
    replica.import(bytes);
    return replica;
  }
}

function mentions(value: unknown, docId: string): boolean {
  const node = object(value);
  if (!node) return false;
  const attrs = object(node.attributes) ?? object(node.attrs);
  if (
    (node.nodeName === "page_mention" || node.type === "page_mention") &&
    (attrs?.doc_id === docId || attrs?.docId === docId)
  )
    return true;
  return children(node).some((child) => mentions(child, docId));
}

function mentionFromContainer(
  value: unknown,
  docId: string,
): { text: string; anchor: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  if ("toDelta" in value && typeof value.toDelta === "function") {
    const delta: unknown = value.toDelta();
    if (Array.isArray(delta)) {
      for (const part of delta) {
        const chunk = object(part);
        const mention = object(object(chunk?.attributes)?.page_mention);
        if (mention?.page_id === docId && typeof chunk?.insert === "string") {
          return {
            text: chunk.insert,
            anchor: String(mention.anchor ?? mention.label ?? docId),
          };
        }
      }
    }
  }
  if ("get" in value && typeof value.get === "function") {
    if ("length" in value && typeof value.length === "number") {
      for (let index = 0; index < value.length; index += 1) {
        const result = mentionFromContainer(value.get(index), docId);
        if (result) return result;
      }
    } else {
      return mentionFromContainer(value.get("children"), docId);
    }
  }
  return undefined;
}
