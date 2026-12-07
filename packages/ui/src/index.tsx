import {
  type ComponentType,
  type CSSProperties,
  type FormEvent,
  type MouseEvent,
  memo,
  type ReactNode,
  type Ref,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  Backlink,
  BulkDeleteAlertView,
  ContextMenuItem,
  DiffBlock,
  DocumentMeta,
  FirstPaintCache,
  ImportSummary,
  LyoHostBridge,
  MarkdownExportSummary,
  OutlineItem,
  PageEntry,
  PdfExportSummary,
  Revision,
  SearchHit,
  SharedCaptureResult,
  SyncConfigView,
  SyncRunSummary,
  VaultStatus,
} from "../../host-bridge/src";
import { BrandMark } from "./BrandMark";
import { showTextInputContextMenu, textInputAt } from "./contextMenu";
import { DocumentSave } from "./document-save";
import { installFocusModality } from "./focusModality";
import {
  activityDate,
  HomeView,
  isUntitled,
  pageTitle,
  Tabs,
  untitledPageLabel,
} from "./HomeView";
import { Icon, type IconName } from "./Icon";
import {
  defaultDeviceName,
  detectPlatform,
  isAndroidPlatform,
  type Platform,
  shortcutLabel,
} from "./platform";

type Width = "standard" | "wide";
type Theme = "system" | "light" | "dark";
type Panel =
  | "search"
  | "trash"
  | "history"
  | "backup"
  | "transfer"
  | "capture"
  | null;

type EditorHeading = { level: number; text: string; position: number };
type MentionPage = {
  pageId: string;
  label: string;
  heading?: string;
  untitled?: boolean;
};
type TransferResult =
  | { kind: "markdown"; summary: MarkdownExportSummary }
  | { kind: "pdf"; summary: PdfExportSummary }
  | { kind: "import"; summary: ImportSummary };

type DiagramRequest = {
  engine: "mermaid" | "plantuml";
  source: string;
  fontStack?: string;
};
type DiagramOutput = { svg: string; error?: string; errorLine?: number };
type AttachmentDownload = { sha256: string; name: string; path: string };

type MobileEditorHandle = {
  act(action: "h2" | "task" | "list" | "code" | "undo" | "dismiss"): void;
};

type EditorProps = {
  mobileEditorRef?: Ref<MobileEditorHandle>;
  docId: string;
  initialSnapshot: Uint8Array;
  widthMode: Width;
  onLocalUpdate: (readUpdate: () => Uint8Array) => void;
  onQueryPages: (query: string, heading?: string) => Promise<MentionPage[]>;
  onOutlineChange: (outline: EditorHeading[]) => void;
  renderDiagram?: (request: DiagramRequest) => Promise<DiagramOutput>;
  showContextMenu: LyoHostBridge["showContextMenu"];
  attachments: Pick<
    LyoHostBridge,
    | "putAttachment"
    | "readAttachment"
    | "getAttachmentMeta"
    | "openAttachment"
    | "downloadAttachment"
    | "revealAttachment"
  > & {
    onDownload: (sha256: string, name: string, path: string) => void;
    onError: (error: unknown) => void;
  };
};

type Popup =
  | {
      kind: "page" | "home-page" | "move";
      id: string;
      anchor: HTMLButtonElement;
    }
  | { kind: "crumbs" | "tools"; anchor: HTMLButtonElement }
  | { kind: "theme"; anchor: HTMLButtonElement; submenu: HTMLButtonElement };

const themes = [
  { value: "system", label: "跟随系统", icon: "monitor" },
  { value: "light", label: "浅色", icon: "sun" },
  { value: "dark", label: "深色", icon: "moon" },
] as const;

type TitleFocus = "focus" | "select";
type OpenPage = {
  meta: DocumentMeta;
  bytes: Uint8Array;
  session: number;
  titleFocus?: TitleFocus | undefined;
};
type Props = {
  bridge: LyoHostBridge;
  Editor: ComponentType<EditorProps>;
  registerCloseGuard?: (flush: () => Promise<void>) => Promise<() => void>;
};

const savedTheme = (): Theme => {
  const value = localStorage.getItem("lyo-theme");
  return value === "light" || value === "dark" ? value : "system";
};
const savedWidth = (): Width =>
  localStorage.getItem("lyo-width") === "wide" ? "wide" : "standard";
const exportDirKey = "lyo-export-dir";
const AUTO_SYNC_INTERVAL_MS = 5 * 60_000;
const AUTO_SYNC_DEBOUNCE_MS = 300;
const autoSyncKey = "lyo-auto-sync";
const readonlySyncTitle =
  "其他设备使用了更新版本的文档格式，本机暂停上传，请更新 Lyo";

function savedAutoSync() {
  return localStorage.getItem(autoSyncKey) !== "off";
}

function syncReady(config: SyncConfigView | null, vault: VaultStatus | null) {
  return Boolean(
    config &&
      (config.vps_paired || config.koofr_configured) &&
      vault?.sync_state !== "read_only",
  );
}

/** Keep an announced failure reason short: host errors can carry long payloads. */
function syncFailureText(reason: string) {
  const text = reason.trim();
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

function syncFailureLabel(result: SyncRunSummary) {
  if (result.detail && result.detail !== "ok" && result.detail !== "同步完成")
    return syncFailureText(result.detail);
  const failed: string[] = [];
  if (!result.vps_healthy) failed.push("VPS 不可用");
  if (!result.koofr_healthy) failed.push("Koofr 不可用");
  return failed.join("，") || "未知原因";
}

/** Structural equality for the small records the host refreshes on a save. */
function sameJson(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function clock(time: number | null | undefined) {
  return time === null || time === undefined
    ? "尚无记录"
    : new Date(time).toLocaleString("zh-CN");
}

function cacheMarkup(text: string) {
  const escaped = text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<p>${escaped}</p>`;
}

function pdfOutputPath(path: string, title: string) {
  const trimmed = path.trim();
  if (/\.pdf$/i.test(trimmed)) return trimmed;
  const directory = trimmed.replace(/[\\/]+$/, "");
  const filename =
    (title.trim() || "lyo-export").replace(/[\\/:*?"<>|]/g, "-").trim() ||
    "lyo-export";
  return `${directory}/${filename}.pdf`;
}

function parentDirectory(path: string) {
  const separator = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (separator < 0) return ".";
  const directory = path.slice(0, separator);
  return !directory || /^[a-z]:$/i.test(directory)
    ? path.slice(0, separator + 1)
    : directory;
}

function pageDescendants(
  tree: Map<string | null, PageEntry[]>,
  pageId: string,
) {
  const visited = new Set([pageId]);
  const pending = [pageId];
  for (const parentId of pending) {
    for (const child of tree.get(parentId) ?? []) {
      if (visited.has(child.doc_id)) continue;
      visited.add(child.doc_id);
      pending.push(child.doc_id);
    }
  }
  return visited;
}

function trashGroups(trash: PageEntry[], live: PageEntry[]) {
  const pages = new Map([...trash, ...live].map((page) => [page.doc_id, page]));
  const grouped = new Map<string, { count: number; edited: boolean }>();
  const members = new Set<string>();
  for (const page of trash) {
    let root = page;
    const seen = new Set([page.doc_id]);
    let parentId = page.parent_id;
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = pages.get(parentId);
      if (parent?.deleted_at === page.deleted_at) root = parent;
      parentId = parent?.parent_id ?? null;
    }
    if (root === page) continue;
    const group = grouped.get(root.doc_id) ?? { count: 0, edited: false };
    group.count++;
    group.edited ||= page.edited_after_delete;
    grouped.set(root.doc_id, group);
    members.add(page.doc_id);
  }
  return trash
    .filter((page) => !members.has(page.doc_id))
    .map((page) => ({ page, group: grouped.get(page.doc_id) }));
}

function moveOptions(
  tree: Map<string | null, PageEntry[]>,
  excluded: Set<string>,
): { page: PageEntry; depth: number }[] {
  const visited = new Set(excluded);
  const options: { page: PageEntry; depth: number }[] = [];
  function visit(parentId: string | null, depth: number) {
    for (const page of tree.get(parentId) ?? []) {
      if (visited.has(page.doc_id)) continue;
      visited.add(page.doc_id);
      options.push({ page, depth });
      visit(page.doc_id, depth + 1);
    }
  }
  visit(null, 0);
  return options;
}

function StaticPage({ cache }: { cache: FirstPaintCache }) {
  const text = cache.html.match(/^<p>([\s\S]*)<\/p>$/)?.[1] ?? "";
  return (
    <div className="lyo-static-page">
      {text
        .replaceAll("&gt;", ">")
        .replaceAll("&lt;", "<")
        .replaceAll("&amp;", "&")}
    </div>
  );
}

function Highlight({ snippet }: { snippet: string }) {
  const pieces = snippet.split(/<b>([\s\S]*?)<\/b>/);
  return (
    <>
      {pieces.map((piece, index) =>
        index % 2 ? <mark key={index}>{piece}</mark> : piece,
      )}
    </>
  );
}

function focusDocumentTitle(mode: TitleFocus) {
  const input = document.getElementById("lyo-title");
  if (input instanceof HTMLInputElement) {
    input.focus();
    if (mode === "select") input.select();
  }
}

function widePreference() {
  return (
    typeof matchMedia === "function" && matchMedia("(min-width: 900px)").matches
  );
}

function LoadingSkeleton({
  variant,
  lines = 4,
  label,
}: {
  variant: "document" | "panel" | "dialog";
  lines?: number;
  label?: string;
}) {
  // The placeholder bars are decorative, but the loading state itself must
  // stay announced: the previous text placeholders were readable.
  const status =
    label ??
    (variant === "document"
      ? "正在加载正文…"
      : variant === "panel"
        ? "正在加载面板…"
        : "正在加载…");
  return (
    <div className={`lyo-skeleton lyo-skeleton--${variant}`} role="status">
      <span className="lyo-sr-only">{status}</span>
      {Array.from({ length: lines }, (_, index) => (
        <span className="lyo-skeleton__line" key={index} aria-hidden="true" />
      ))}
    </div>
  );
}

export function LyoWorkspaceApp({ bridge, Editor, registerCloseGuard }: Props) {
  const platform = detectPlatform(
    typeof navigator === "undefined" ? undefined : navigator,
  );
  const android = isAndroidPlatform(platform);
  useLayoutEffect(() => {
    document.documentElement.dataset.platform = platform;
  }, [platform]);
  const [pages, setPages] = useState<PageEntry[]>([]);
  const [recent, setRecent] = useState<PageEntry[]>([]);
  const [trash, setTrash] = useState<PageEntry[]>([]);
  const [deleteRequest, setDeleteRequest] = useState<{
    page: PageEntry;
    count: number;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [doc, setDoc] = useState<OpenPage | null>(null);
  const [title, setTitle] = useState("");
  const [cache, setCache] = useState<FirstPaintCache | null>(null);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const MemoEditor = useMemo(() => memo(Editor), [Editor]);
  const showContextMenu = useCallback<LyoHostBridge["showContextMenu"]>(
    (items, at) => bridge.showContextMenu(items, at),
    [bridge],
  );
  const pageContextMenu =
    useRef<(row: HTMLElement, event: globalThis.MouseEvent) => void>(null);
  useEffect(() => {
    const onContextMenu = (event: globalThis.MouseEvent) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      if (!(event.target instanceof window.Element)) return;
      const at = { x: event.clientX, y: event.clientY };
      const field = textInputAt(event.target);
      if (field) {
        void showTextInputContextMenu(bridge, field, at).catch(() => {});
        return;
      }
      const row = event.target.closest<HTMLElement>("[data-context-page]");
      if (row) pageContextMenu.current?.(row, event);
    };
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, [bridge]);
  const [editorOutline, setEditorOutline] = useState<EditorHeading[] | null>(
    null,
  );
  const [links, setLinks] = useState<Backlink[]>([]);
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [syncConfig, setSyncConfig] = useState<SyncConfigView | null>(null);
  const [bulkAlerts, setBulkAlerts] = useState<BulkDeleteAlertView[]>([]);
  const [syncRun, setSyncRun] = useState<SyncRunSummary | null>(null);
  const [syncFailed, setSyncFailed] = useState(false);
  const [syncFailureReason, setSyncFailureReason] = useState("");
  const [statusLoaded, setStatusLoaded] = useState(false);
  const [syncRunning, setSyncRunning] = useState(false);
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(savedAutoSync);
  const [theme, setTheme] = useState<Theme>(savedTheme);
  const [width, setWidth] = useState<Width>(savedWidth);
  const [dark, setDark] = useState(
    () =>
      typeof matchMedia === "function" &&
      matchMedia("(prefers-color-scheme: dark)").matches,
  );
  const [left, setLeft] = useState(() => !android && widePreference());
  const [right, setRight] = useState(() => !android && widePreference());
  const [panel, setPanel] = useState<Panel>(null);
  const [error, setError] = useState("");
  const [downloadedAttachment, setDownloadedAttachment] =
    useState<AttachmentDownload | null>(null);
  const [opening, setOpening] = useState(true);
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const [captureNotice, setCaptureNotice] = useState(false);
  const [captureError, setCaptureError] = useState("");
  const [capturing, setCapturing] = useState(false);
  const mobileEditor = useRef<MobileEditorHandle>(null);
  const capturingRef = useRef(false);
  const [keyboardInset, setKeyboardInset] = useState(0);
  const [editorFocused, setEditorFocused] = useState(false);

  const [popup, setPopup] = useState<Popup | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [revisions, setRevisions] = useState<Revision[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [trashLoading, setTrashLoading] = useState(false);
  const [selectedRevision, setSelectedRevision] = useState<string | null>(null);
  const [diff, setDiff] = useState<DiffBlock[]>([]);
  const [busy, setBusy] = useState(false);
  const [transferPath, setTransferPath] = useState("");
  const [importPath, setImportPath] = useState("");
  const [wolaiPath, setWolaiPath] = useState("");
  const [transferResult, setTransferResult] = useState<TransferResult | null>(
    null,
  );
  const [scrolled, setScrolled] = useState(false);
  const [activeHeading, setActiveHeading] = useState(0);

  const session = useRef(0);
  const transition = useRef(0);
  const active = useRef<string | null>(null);
  const editorRoot = useRef<HTMLElement>(null);
  const leftToggleRef = useRef<HTMLButtonElement>(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const rightToggleRef = useRef<HTMLButtonElement>(null);
  const rightPanelRef = useRef<HTMLElement>(null);
  const saves = useRef<{ docId: string; queue: DocumentSave } | null>(null);
  const syncInFlight = useRef<Promise<void> | null>(null);
  const syncQueued = useRef(false);
  const syncFailureKey = useRef("");
  const autoSaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const autoSyncTimer = useRef<ReturnType<typeof setInterval> | undefined>(
    undefined,
  );
  const autoSyncEnabledRef = useRef(autoSyncEnabled);
  const syncConfigRef = useRef<SyncConfigView | null>(syncConfig);
  const statusRef = useRef<VaultStatus | null>(status);
  const autoStartupAttempted = useRef(false);
  autoSyncEnabledRef.current = autoSyncEnabled;
  syncConfigRef.current = syncConfig;
  statusRef.current = status;
  const docId = doc?.meta.doc_id;
  const report = useCallback((problem: unknown) => {
    setError(problem instanceof Error ? problem.message : String(problem));
  }, []);
  // Recheck mounted cards after synchronization can make missing blobs local.
  const attachments = useMemo<EditorProps["attachments"]>(
    () => ({
      putAttachment: (name, mime, bytes) =>
        bridge.putAttachment(name, mime, bytes),
      readAttachment: (sha256) => bridge.readAttachment(sha256),
      getAttachmentMeta: (sha256) => bridge.getAttachmentMeta(sha256),
      openAttachment: (sha256, name) => bridge.openAttachment(sha256, name),
      downloadAttachment: (sha256, name) =>
        bridge.downloadAttachment(sha256, name),
      revealAttachment: (sha256, name, path) =>
        bridge.revealAttachment(sha256, name, path),
      onDownload: (sha256, name, path) =>
        setDownloadedAttachment({ sha256, name, path }),
      onError: report,
    }),
    [bridge, report, syncRun],
  );
  const loadDiagramRenderer = useMemo(() => {
    const load = async () => {
      const diagrams = await import("@lyo/diagrams/src/index");
      return {
        render: diagrams.createDiagramRenderer(bridge),
        parseErrorLine: diagrams.parseDiagramErrorLine,
      };
    };
    let loading: ReturnType<typeof load> | undefined;
    return () => (loading ??= load());
  }, [bridge]);
  const diagramTheme =
    theme === "dark" || (theme === "system" && dark) ? "dark" : "default";
  const diagramRenderer = useCallback(
    async (request: DiagramRequest): Promise<DiagramOutput> => {
      const { render, parseErrorLine } = await loadDiagramRenderer();
      try {
        return await render({ ...request, theme: diagramTheme });
      } catch (reason) {
        const error = reason instanceof Error ? reason.message : String(reason);
        const errorLine = parseErrorLine(request.engine, error);
        return errorLine === undefined
          ? { svg: "", error }
          : { svg: "", error, errorLine };
      }
    },
    [loadDiagramRenderer, diagramTheme],
  );
  const safely = useCallback(
    (operation: Promise<unknown>) => void operation.catch(report),
    [report],
  );

  const refresh = useCallback(async () => {
    try {
      const [tree, visited, recycle, vault, config, alerts] = await Promise.all(
        [
          bridge.listPages(),
          bridge.listRecent(50),
          bridge.listTrash(),
          bridge.getVaultStatus(),
          bridge.getSyncConfig(),
          bridge.listBulkDeleteAlerts(),
        ],
      );
      setPages(tree);
      setRecent(visited);
      setTrash(recycle);
      setStatus(vault);
      setSyncConfig(config);
      setBulkAlerts(alerts);
      return tree;
    } finally {
      // The first attempt has settled either way, so panels stop showing a
      // skeleton even when the vault status call failed.
      setStatusLoaded(true);
    }
  }, [bridge]);

  const refreshContext = useCallback(
    async (id: string) => {
      const [headings, backlinks] = await Promise.all([
        bridge.extractOutline(id),
        bridge.listBacklinks(id),
      ]);
      if (active.current !== id) return;
      // Saving runs this on every debounce tick; keep the panel state when the
      // stored context has not moved so the workspace does not re-render.
      setOutline((current) =>
        sameJson(current, headings) ? current : headings,
      );
      setLinks((current) =>
        sameJson(current, backlinks) ? current : backlinks,
      );
    },
    [bridge],
  );

  const remember = useCallback(
    async (id: string) => {
      const metadata = await bridge.getDocumentMeta(id);
      if (active.current !== id) return;
      await bridge.saveFirstPaintCache({
        doc_id: id,
        html: cacheMarkup(metadata.plain_text),
      });
    },
    [bridge],
  );

  const performSync = useCallback(
    async (automatic: boolean) => {
      if (
        automatic &&
        (!autoSyncEnabledRef.current ||
          document.visibilityState === "hidden" ||
          !syncReady(syncConfigRef.current, statusRef.current))
      ) {
        return;
      }
      const existing = syncInFlight.current;
      if (existing) {
        syncQueued.current = true;
        return existing;
      }
      setSyncRunning(true);
      const flight = (async () => {
        try {
          const result = await bridge.triggerSync();
          const failed =
            !result.read_only && !result.vps_healthy && !result.koofr_healthy;
          const reason = failed ? syncFailureLabel(result) : "";
          const failureKey = `${failed ? "error" : "ok"}:${reason}`;
          if (failureKey !== syncFailureKey.current) {
            syncFailureKey.current = failureKey;
            setSyncFailed(failed);
            setSyncFailureReason(reason);
          }
          setSyncRun(result);
          await refresh();
        } catch (problem) {
          const reason = syncFailureText(
            problem instanceof Error ? problem.message : String(problem),
          );
          const failureKey = `error:${reason}`;
          if (failureKey !== syncFailureKey.current) {
            syncFailureKey.current = failureKey;
            setSyncFailed(true);
            setSyncFailureReason(reason);
          }
          if (!automatic) throw problem;
        } finally {
          setSyncRunning(false);
          syncInFlight.current = null;
          if (syncQueued.current) {
            syncQueued.current = false;
            setTimeout(() => void performSync(true), AUTO_SYNC_DEBOUNCE_MS);
          }
        }
      })();
      syncInFlight.current = flight;
      return flight;
    },
    [bridge, refresh],
  );

  const scheduleAutoSync = useCallback(() => {
    if (!autoSyncEnabledRef.current) return;
    clearTimeout(autoSaveTimer.current);
    autoSaveTimer.current = setTimeout(() => {
      autoSaveTimer.current = undefined;
      if (document.visibilityState === "hidden") return;
      void performSync(true);
    }, AUTO_SYNC_DEBOUNCE_MS);
  }, [performSync]);

  const openPage = useCallback(
    async (id: string, titleFocus?: TitleFocus) => {
      const request = ++transition.current;
      if (id === active.current) {
        setOpening(false);
        setPopup(null);
        if (android || !widePreference()) setLeft(false);
        if (titleFocus) focusDocumentTitle(titleFocus);
        return;
      }
      setOpening(true);
      try {
        await saves.current?.queue.flush();
        if (request !== transition.current) return;
        const [meta, bytes] = await Promise.all([
          bridge.getDocumentMeta(id),
          bridge.loadDocumentSnapshotBytes(id),
        ]);
        if (request !== transition.current) return;
        if (saves.current?.queue.pending) await saves.current.queue.flush();
        if (request !== transition.current) return;
        active.current = id;
        const queue = new DocumentSave(async ({ bytes, batch }) => {
          const changed = await bridge.applyDocumentUpdateBytes(
            id,
            bytes,
            batch,
            "local",
          );
          scheduleAutoSync();
          if (!changed) return;
          safely(
            Promise.all([
              remember(id),
              refreshContext(id),
              bridge
                .getVaultStatus()
                .then((vault) =>
                  setStatus((current) =>
                    sameJson(current, vault) ? current : vault,
                  ),
                ),
            ]),
          );
        }, report);
        saves.current = { docId: id, queue };
        setDoc({ meta, bytes, session: ++session.current, titleFocus });
        setTitle(isUntitled(meta) ? "" : meta.title);
        setOutline([]);
        setEditorOutline(null);
        setLinks([]);
        setPopup(null);
        if (android || !widePreference()) setLeft(false);
        await bridge.recordPageOpened(id);
        await Promise.all([refresh(), refreshContext(id), remember(id)]);
      } finally {
        if (request === transition.current) setOpening(false);
      }
    },
    [
      android,
      bridge,
      refresh,
      refreshContext,
      remember,
      report,
      safely,
      scheduleAutoSync,
    ],
  );

  useLayoutEffect(() => {
    if (doc?.titleFocus) focusDocumentTitle(doc.titleFocus);
  }, [doc]);

  useEffect(() => {
    let current = true;
    safely(
      (async () => {
        try {
          await bridge.purgeExpiredTrash(30).catch(report);
          const first = await bridge.loadFirstPaintCache().catch(() => null);
          if (!current) return;
          setCache(first);
          const [tree, visited] = await Promise.all([
            bridge.listPages(),
            bridge.listRecent(1),
          ]);
          const initial =
            visited[0] ?? tree.find((page) => page.doc_id === first?.doc_id);
          if (!current) return;
          if (initial) await openPage(initial.doc_id);
          else await refresh();
        } finally {
          if (current) {
            setOpening(false);
            setWorkspaceReady(true);
          }
        }
      })(),
    );
    return () => {
      current = false;
    };
  }, [bridge, openPage, refresh, report, safely]);

  const openCapture = useCallback(
    async (capture: SharedCaptureResult) => {
      setCollapsed((previous) => {
        if (!previous.has(capture.inbox_id)) return previous;
        const next = new Set(previous);
        next.delete(capture.inbox_id);
        return next;
      });
      setPanel(null);
      setCaptureNotice(true);
      scheduleAutoSync();
      await openPage(capture.doc_id);
    },
    [openPage, scheduleAutoSync],
  );

  useEffect(() => {
    if (!workspaceReady) return;
    let current = true;
    let draining = false;
    let requested = false;
    const drain = async () => {
      requested = true;
      if (draining) return;
      draining = true;
      try {
        do {
          requested = false;
          let capture = await bridge.takePendingSharedCapture();
          while (current && capture) {
            await openCapture(capture);
            if (!current) break;
            capture = await bridge.takePendingSharedCapture();
          }
        } while (current && requested);
      } catch (error) {
        if (current) report(error);
      } finally {
        draining = false;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") void drain();
    };
    const onShare = () => {
      if (document.visibilityState !== "hidden") void drain();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("lyo-pending-share", onShare);
    void drain();
    return () => {
      current = false;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("lyo-pending-share", onShare);
    };
  }, [bridge, openCapture, report, workspaceReady]);

  useEffect(() => {
    if (!android) return;
    const viewport = window.visualViewport;
    if (!viewport) return;
    const adjust = () =>
      setKeyboardInset(
        Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop),
      );
    viewport.addEventListener("resize", adjust);
    viewport.addEventListener("scroll", adjust);
    adjust();
    return () => {
      viewport.removeEventListener("resize", adjust);
      viewport.removeEventListener("scroll", adjust);
    };
  }, [android]);

  async function submitCapture(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (capturingRef.current) return;
    const form = new FormData(event.currentTarget);
    const title = String(form.get("title") ?? "").trim();
    const body = String(form.get("body") ?? "");
    const url = /^https?:\/\/\S+$/iu.test(body.trim()) ? body.trim() : null;
    if (!body.trim()) {
      setCaptureError("请输入正文或链接");
      return;
    }
    capturingRef.current = true;
    setCapturing(true);
    setCaptureError("");
    try {
      await openCapture(
        await bridge.captureSharedContent({
          title,
          text: url ? null : body,
          url,
          attachments: [],
        }),
      );
    } catch (error) {
      setCaptureError(error instanceof Error ? error.message : String(error));
    } finally {
      capturingRef.current = false;
      setCapturing(false);
    }
  }

  useEffect(() => {
    const media =
      typeof matchMedia === "function"
        ? matchMedia("(prefers-color-scheme: dark)")
        : null;
    const onChange = (event: MediaQueryListEvent) => setDark(event.matches);
    media?.addEventListener("change", onChange);
    return () => media?.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (android || typeof matchMedia !== "function") return;
    const viewport = matchMedia("(min-width: 900px)");
    const resize = (event: MediaQueryListEvent) => {
      setLeft(event.matches);
      setRight(event.matches);
    };
    viewport.addEventListener("change", resize);
    return () => viewport.removeEventListener("change", resize);
  }, [android]);

  useEffect(() => {
    localStorage.setItem("lyo-theme", theme);
  }, [theme]);
  useEffect(() => {
    localStorage.setItem("lyo-width", width);
  }, [width]);

  useEffect(() => {
    localStorage.setItem(autoSyncKey, autoSyncEnabled ? "on" : "off");
    if (!autoSyncEnabled) {
      clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = undefined;
    }
  }, [autoSyncEnabled]);

  useEffect(() => {
    document.title = docId ? pageTitle({ title }) : "Lyo";
  }, [docId, title]);

  useEffect(() => {
    const documentElement = editorRoot.current;
    if (!documentElement) return;
    documentElement.scrollTop = 0;
    setScrolled(false);
    if (
      typeof requestAnimationFrame !== "function" ||
      typeof cancelAnimationFrame !== "function"
    )
      return;
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() =>
        setScrolled(documentElement.scrollTop > 0),
      );
    };
    documentElement.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      documentElement.removeEventListener("scroll", onScroll);
    };
  }, [docId]);

  useEffect(() => {
    if (typeof IntersectionObserver !== "function") return;
    // The heading list is cached per document session. Typing changes the DOM
    // constantly, so neither the intersection callback nor the mutation
    // callback may re-query the whole editor tree on every event.
    let headings: Element[] = [];
    const observed = new Set<Element>();
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.find((entry) => entry.isIntersecting);
        if (!visible) return;
        const index = headings.indexOf(visible.target as Element);
        if (index >= 0) setActiveHeading(index);
      },
      { root: editorRoot.current, threshold: 0.1 },
    );
    const syncHeadings = () => {
      headings = Array.from(
        editorRoot.current?.querySelectorAll(".ProseMirror :is(h1,h2,h3,h4)") ??
          [],
      );
      for (const heading of headings) {
        if (observed.has(heading)) continue;
        observed.add(heading);
        observer.observe(heading);
      }
    };
    syncHeadings();
    const touchesHeading = (nodes: NodeList) =>
      Array.from(nodes).some((node) => {
        // nodeType keeps this independent of the Element global, which is not
        // present in every host realm.
        if (node.nodeType !== 1) return false;
        const element = node as Element;
        return (
          element.matches("h1,h2,h3,h4") ||
          Boolean(element.querySelector("h1,h2,h3,h4"))
        );
      });
    const root = editorRoot.current;
    const mutations =
      typeof MutationObserver === "function"
        ? new MutationObserver((records) => {
            if (
              records.some(
                (record) =>
                  touchesHeading(record.addedNodes) ||
                  touchesHeading(record.removedNodes),
              )
            )
              syncHeadings();
          })
        : undefined;
    if (root) mutations?.observe(root, { childList: true, subtree: true });
    return () => {
      mutations?.disconnect();
      observer.disconnect();
    };
  }, [doc?.session]);

  useEffect(() => installFocusModality(), []);

  useEffect(() => {
    if (!left || (!android && widePreference())) return;
    queueMicrotask(() => searchTriggerRef.current?.focus());
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && event.key === "Escape") {
        setLeft(false);
        setRight(false);
        leftToggleRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [android, left]);

  useEffect(() => {
    if (!right || typeof matchMedia !== "function") return;
    const media = matchMedia("(max-width: 1279px)");
    if (!media.matches) return;
    const close = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        !rightPanelRef.current?.contains(target) &&
        !rightToggleRef.current?.contains(target)
      ) {
        setRight(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && event.key === "Escape") {
        setRight(false);
        rightToggleRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [right]);

  useEffect(() => {
    if (panel !== "transfer") return;
    const saved = localStorage.getItem(exportDirKey);
    setTransferPath(saved ?? "");
    if (saved) return;
    let current = true;
    safely(
      bridge.defaultExportDir().then((directory) => {
        if (current) setTransferPath((path) => path || directory);
      }),
    );
    return () => {
      current = false;
    };
  }, [bridge, panel, safely]);

  useEffect(() => {
    if (deleteRequest) return;
    const shortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPanel((value) => (value === "search" ? null : "search"));
      }
    };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [deleteRequest]);

  useEffect(() => {
    const flush = () =>
      safely(saves.current?.queue.flush() ?? Promise.resolve());
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    const onUnload = (event: BeforeUnloadEvent) => {
      if (saves.current?.queue.pending) {
        flush();
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const close = registerCloseGuard?.(async () => {
      await saves.current?.queue.flush();
    });
    if (close) safely(close);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", flush);
    window.addEventListener("beforeunload", onUnload);
    return () => {
      clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = undefined;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", flush);
      window.removeEventListener("beforeunload", onUnload);
      if (close) void close.then((unbind) => unbind()).catch(() => {});
    };
  }, [registerCloseGuard, safely]);

  // Pairing state as a value, so effects below do not restart whenever a
  // refresh hands back a new config object with identical contents.
  const syncConfigured = Boolean(
    syncConfig && (syncConfig.vps_paired || syncConfig.koofr_configured),
  );

  // Startup pull: once, as soon as the pairing state is known.
  useEffect(() => {
    if (opening || !syncConfigured || !autoSyncEnabled) return;
    if (autoStartupAttempted.current) return;
    autoStartupAttempted.current = true;
    void performSync(true);
  }, [autoSyncEnabled, opening, performSync, syncConfigured]);

  // Fixed-cadence pull plus the catch-up on becoming visible. The timer must
  // keep its cadence across refreshes and page switches, so it only depends on
  // the switch and the stable runner; performSync itself skips unconfigured,
  // read-only and hidden states.
  useEffect(() => {
    if (!autoSyncEnabled) return;
    const onVisibility = () => {
      if (document.visibilityState === "visible") void performSync(true);
    };
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void performSync(true);
    }, AUTO_SYNC_INTERVAL_MS);
    autoSyncTimer.current = timer;
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      if (autoSyncTimer.current === timer) autoSyncTimer.current = undefined;
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [autoSyncEnabled, performSync]);

  const saveBody = useCallback(
    (readUpdate: () => Uint8Array) => {
      if (saves.current?.docId === docId)
        saves.current?.queue.enqueue(readUpdate);
    },
    [docId],
  );

  const queryPages = useCallback(
    (query: string) => bridge.searchPages(query, 20),
    [bridge],
  );

  const queryMentionPages = useCallback(
    async (query: string, heading?: string): Promise<MentionPage[]> => {
      const found = query.trim()
        ? await queryPages(query)
        : await bridge.listRecent(8);
      const pages = found.map(({ doc_id, title }) => ({
        pageId: doc_id,
        label: pageTitle({ title }),
        ...(isUntitled({ title }) ? { untitled: true } : {}),
      }));
      if (heading === undefined) return pages;
      const normalizedHeading = heading.toLocaleLowerCase();
      const matches: MentionPage[] = [];
      // Every candidate page is scanned, but at most a handful of outline
      // reads run at once so a long result list cannot flood the vault.
      const batchSize = 5;
      for (let start = 0; start < pages.length; start += batchSize) {
        const batch = pages.slice(start, start + batchSize);
        const scanned = await Promise.all(
          batch.map(async (page) => ({
            page,
            outline: await bridge.extractOutline(page.pageId),
          })),
        );
        for (const { page, outline } of scanned) {
          for (const item of outline) {
            if (item.title.toLocaleLowerCase().includes(normalizedHeading))
              matches.push({ ...page, heading: item.title });
          }
        }
      }
      return matches;
    },
    [bridge, queryPages],
  );

  const createPage = useCallback(
    async (parentId: string | null) => {
      const id = await bridge.createPage(parentId, "");
      if (parentId)
        setCollapsed((items) => {
          const next = new Set(items);
          next.delete(parentId);
          return next;
        });
      await openPage(id, "focus");
    },
    [bridge, openPage],
  );

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        !event.repeat &&
        !event.defaultPrevented &&
        !event.isComposing &&
        event.key.toLowerCase() === "n" &&
        !panel &&
        !deleteRequest &&
        !opening
      ) {
        event.preventDefault();
        safely(createPage(null));
      }
    };
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [createPage, deleteRequest, opening, panel, safely]);

  async function saveTitle() {
    if (!docId || doc.meta.read_only) return;
    const value = title.trim();
    const previous = pages.find((page) => page.doc_id === docId)?.title;
    if (previous !== value) {
      await bridge.renamePage(docId, value);
      await refresh();
    }
    if (active.current === docId)
      setTitle((current) => (current === title ? value : current));
  }

  const clearDocument = () => {
    active.current = null;
    saves.current = null;
    setDoc(null);
    setCache(null);
    setOutline([]);
    setEditorOutline(null);
    setLinks([]);
  };

  async function showHome() {
    const request = ++transition.current;
    try {
      await saves.current?.queue.flush();
      if (request !== transition.current) return;
      clearDocument();
      setPopup(null);
      if (android || !widePreference()) setLeft(false);
    } finally {
      if (request === transition.current) setOpening(false);
    }
  }

  async function removePage(id: string, includeChildren: boolean) {
    if (includeChildren || active.current === id) {
      await saves.current?.queue.flush();
    }
    await bridge.softDeletePage(id, includeChildren);
    const remaining = await refresh();
    if (
      active.current &&
      !remaining.some((page) => page.doc_id === active.current)
    ) {
      clearDocument();
    }
  }

  async function requestDelete(page: PageEntry) {
    const children = new Map<string | null, PageEntry[]>();
    for (const entry of [...pages, ...trash]) {
      const siblings = children.get(entry.parent_id) ?? [];
      siblings.push(entry);
      children.set(entry.parent_id, siblings);
    }
    const descendants = pageDescendants(children, page.doc_id);
    const count = pages.filter(
      (entry) => entry.doc_id !== page.doc_id && descendants.has(entry.doc_id),
    ).length;
    if (count > 0) setDeleteRequest({ page, count });
    else await removePage(page.doc_id, false);
  }

  async function confirmDelete(id: string, includeChildren: boolean) {
    setDeleting(true);
    try {
      await removePage(id, includeChildren);
      setDeleteRequest(null);
    } finally {
      setDeleting(false);
    }
  }

  async function showHistory() {
    if (!docId) return;
    setPanel("history");
    setHistoryLoading(true);
    setSelectedRevision(null);
    setDiff([]);
    // Drop the previous document's list up front: if the load fails the panel
    // must not keep offering revisions that belong to another page.
    setRevisions([]);
    try {
      await saves.current?.queue.flush();
      setRevisions((await bridge.listRevisions(docId)).slice(0, 200));
    } finally {
      setHistoryLoading(false);
    }
  }

  async function exportMarkdown(includeChildren: boolean) {
    const directory = transferPath.trim();
    if (!docId || !directory) return;
    await saves.current?.queue.flush();
    const summary = await bridge.exportMarkdown(
      docId,
      directory,
      includeChildren,
    );
    localStorage.setItem(exportDirKey, directory);
    setTransferResult({ kind: "markdown", summary });
  }

  async function exportPdf() {
    if (!docId || !transferPath.trim()) return;
    await saves.current?.queue.flush();
    const pdfTheme = theme === "system" ? (dark ? "dark" : "light") : theme;
    const summary = await bridge.exportPdf(
      docId,
      pdfOutputPath(transferPath, title),
      pdfTheme,
    );
    localStorage.setItem(exportDirKey, parentDirectory(summary.output_path));
    setTransferResult({ kind: "pdf", summary });
  }

  async function importMarkdown() {
    if (!importPath.trim()) return;
    const summary = await bridge.importMarkdown(
      importPath.trim(),
      docId ?? null,
    );
    setTransferResult({ kind: "import", summary });
    await refresh();
    const importedId = summary.created_doc_ids[0];
    if (importedId) await openPage(importedId);
  }

  async function importWolai() {
    const path = wolaiPath.trim();
    if (!path) return;
    const previous = active.current;
    await saves.current?.queue.flush();
    ++transition.current;
    active.current = null;
    saves.current = null;
    setDoc(null);
    setCache(null);
    let next = previous;
    try {
      const summary = await bridge.importWolai(path, null);
      setTransferResult({ kind: "import", summary });
      next = summary.created_doc_ids[0] ?? previous;
      await refresh();
    } finally {
      if (next) await openPage(next);
    }
  }

  async function restoreRevision() {
    if (!docId || !selectedRevision || doc.meta.read_only) return;
    await saves.current?.queue.flush();
    ++transition.current;
    active.current = null;
    saves.current = null;
    setDoc(null);
    setCache(null);
    try {
      await bridge.restoreRevision(docId, selectedRevision);
      setPanel(null);
    } finally {
      await openPage(docId);
    }
  }

  const confirm = (operation: () => Promise<void>) => {
    setBusy(true);
    setError("");
    safely(operation().finally(() => setBusy(false)));
  };

  const runSync = () => performSync(false);

  const tree = useMemo(() => {
    const byParent = new Map<string | null, PageEntry[]>();
    const known = new Set(pages.map((item) => item.doc_id));
    for (const page of pages) {
      const key =
        page.parent_id && known.has(page.parent_id) ? page.parent_id : null;
      const siblings = byParent.get(key) ?? [];
      siblings.push(page);
      byParent.set(key, siblings);
    }
    return byParent;
  }, [pages]);

  const byId = useMemo(
    () => new Map(pages.map((page) => [page.doc_id, page])),
    [pages],
  );
  const pinned = useMemo(() => pages.filter((page) => page.pinned), [pages]);
  const crumbs: PageEntry[] = [];
  const currentPage = docId ? byId.get(docId) : undefined;
  let ancestor = currentPage?.parent_id
    ? byId.get(currentPage.parent_id)
    : undefined;
  const seenCrumbs = new Set([docId]);
  while (ancestor && !seenCrumbs.has(ancestor.doc_id)) {
    crumbs.unshift(ancestor);
    seenCrumbs.add(ancestor.doc_id);
    ancestor = ancestor.parent_id ? byId.get(ancestor.parent_id) : undefined;
  }

  function pageMenuItems(
    page: PageEntry,
    kind: "page" | "home-page",
    anchor: HTMLButtonElement,
  ) {
    type Action = ContextMenuItem &
      (
        | { separator: true }
        | { icon: IconName; danger?: true; run: () => void }
      );
    const finish = (operation: () => Promise<unknown>) => {
      setPopup(null);
      anchor.focus({ preventScroll: true });
      safely(operation());
    };
    const actions: Action[] = [
      kind === "page"
        ? {
            id: "new-child",
            label: "新建子页面",
            icon: "page-plus",
            run: () => finish(() => createPage(page.doc_id)),
          }
        : {
            id: "open",
            label: "打开",
            icon: "doc",
            run: () => finish(() => openPage(page.doc_id)),
          },
      {
        id: "pin",
        label: page.pinned ? "取消置顶" : "置顶收藏",
        icon: page.pinned ? "pin-off" : "pin",
        run: () => finish(() => bridge.togglePin(page.doc_id).then(refresh)),
      },
    ];
    if (kind === "page")
      actions.push(
        {
          id: "rename",
          label: "重命名",
          icon: "edit",
          run: () => finish(() => openPage(page.doc_id, "select")),
        },
        {
          id: "move",
          label: "移动到…",
          icon: "move",
          run: () => setPopup({ kind: "move", id: page.doc_id, anchor }),
        },
        {
          id: "copy-link",
          label: "复制链接",
          icon: "link",
          run: () =>
            finish(async () => {
              await navigator.clipboard?.writeText(
                `lyo://${encodeURIComponent(page.doc_id)}`,
              );
            }),
        },
      );
    actions.push(
      { id: "page-separator", label: "", separator: true },
      {
        id: "trash",
        label: "移入回收站",
        icon: "trash",
        danger: true,
        run: () => finish(() => requestDelete(page)),
      },
    );
    return actions;
  }

  pageContextMenu.current = (row, event) => {
    const id = row.dataset.contextPage;
    const page = id && byId.get(id);
    const anchor = row.querySelector<HTMLButtonElement>(
      ".lyo-tree-menu, .lyo-nav-label",
    );
    if (!page || !anchor) return;
    setPopup(null);
    const actions = pageMenuItems(page, "page", anchor);
    safely(
      bridge
        .showContextMenu(
          actions.map(({ id, label, separator }) => ({
            id,
            label,
            ...(separator ? { separator } : {}),
          })),
          { x: event.clientX, y: event.clientY },
        )
        .then((id) => {
          const action = actions.find((item) => item.id === id);
          if (anchor.isConnected && action && "run" in action) action.run();
        }),
    );
  };

  function navRow(page: PageEntry) {
    return (
      <button
        key={page.doc_id}
        type="button"
        className="lyo-nav-label"
        aria-current={page.doc_id === docId ? "page" : undefined}
        onClick={() => safely(openPage(page.doc_id))}
      >
        <span className="lyo-page-icon" aria-hidden>
          {page.icon ? page.icon : <Icon name="doc" />}
        </span>
        <span data-untitled={isUntitled(page)}>{pageTitle(page)}</span>
      </button>
    );
  }

  function treeRows(parent: string | null, depth = 0): ReactNode {
    return tree.get(parent)?.map((page) => {
      const id = page.doc_id;
      const children = tree.get(id)?.length ?? 0;
      const folded = collapsed.has(id);
      return (
        <li key={id}>
          <div
            className="lyo-tree-row"
            data-context-page={page.doc_id}
            data-active={page.doc_id === docId ? "true" : undefined}
            data-menu-open={
              ((popup?.kind === "page" || popup?.kind === "move") &&
                popup.id === id) ||
              undefined
            }
            style={{ "--lyo-shell-depth": depth } as CSSProperties}
          >
            {children > 0 ? (
              <button
                type="button"
                className="lyo-icon-btn lyo-tree-disclosure"
                aria-expanded={!folded}
                aria-label={`展开或折叠 ${pageTitle(page)}`}
                onClick={() =>
                  setCollapsed((items) => {
                    const next = new Set(items);
                    if (!next.delete(id)) next.add(id);
                    return next;
                  })
                }
              >
                <Icon name="chevron-right" size={12} />
              </button>
            ) : (
              <span
                className="lyo-disclosure-spacer"
                data-leaf
                aria-hidden="true"
              />
            )}
            {navRow(page)}
            <button
              type="button"
              className="lyo-icon-btn lyo-tree-add"
              aria-label={`在 ${pageTitle(page)} 下新建子页面`}
              onClick={() => safely(createPage(id))}
            >
              <Icon name="plus" size={14} />
            </button>
            {pageActions(page, "page")}
          </div>
          {children > 0 && !folded && <ul>{treeRows(id, depth + 1)}</ul>}
        </li>
      );
    });
  }

  function selectHeading(index: number) {
    setActiveHeading(index);
    const headings = editorRoot.current?.querySelectorAll(
      ".ProseMirror :is(h1,h2,h3,h4)",
    );
    if (!headings) return;
    Array.from(headings)
      .filter((heading) => heading.textContent)
      [index]?.scrollIntoView?.({ block: "start", behavior: "instant" });
  }

  const visibleOutline = useMemo(
    () =>
      editorOutline?.map(({ level, text, position }) => ({
        level,
        title: text,
        anchor_id: String(position),
      })) ?? outline,
    [editorOutline, outline],
  );
  const outlineMinLevel = useMemo(
    () =>
      visibleOutline.reduce(
        (minimum, item) => Math.min(minimum, item.level),
        visibleOutline[0]?.level ?? 1,
      ),
    [visibleOutline],
  );
  const configured = Boolean(
    syncConfig?.vps_url ||
      syncConfig?.koofr_webdav_url ||
      syncConfig?.koofr_configured,
  );
  let syncState = "offline";
  let syncLabel = "仅本地保存";
  let syncText = syncLabel;
  const syncTitle =
    status?.sync_state === "read_only" ? readonlySyncTitle : undefined;
  if (status?.sync_state === "read_only") {
    syncState = "readonly";
    syncLabel = "只读 · 需更新 Lyo";
    syncText = syncLabel;
  } else if (syncRunning) {
    syncState = "syncing";
    syncLabel = "同步中";
    syncText = syncLabel;
  } else if (configured && (syncFailed || status?.sync_state === "error")) {
    syncState = "error";
    syncText = "同步失败";
    syncLabel = syncFailureReason
      ? `同步失败（${syncFailureReason}）`
      : syncText;
  } else if (configured && status?.sync_state === "synced") {
    syncState = "synced";
    syncLabel = "已同步";
    syncText = syncLabel;
  } else if (configured) {
    syncState = "pending";
    syncLabel = `${status?.pending_outbox ?? 0} 项待同步`;
    syncText = syncLabel;
  }
  const lastActivity = [
    { time: status?.last_sync_at, label: "已同步" },
    { time: status?.last_snapshot_at, label: "已创建快照" },
    { time: status?.last_backup_at, label: "已备份" },
  ].reduce<{ time: number; label: string } | null>(
    (latest, event) =>
      event.time != null && (!latest || event.time >= latest.time)
        ? { time: event.time, label: event.label }
        : latest,
    null,
  );
  const preview =
    cache && (docId === cache.doc_id || (!doc && opening)) ? (
      <StaticPage cache={cache} />
    ) : null;
  const menuPage = popup && "id" in popup ? byId.get(popup.id) : undefined;
  const moveExcluded =
    menuPage && popup?.kind === "move"
      ? pageDescendants(tree, menuPage.doc_id)
      : null;
  const hiddenCrumbs = crumbs.length > 2 ? crumbs.slice(1, -1) : [];

  function closePopup(restoreFocus: boolean) {
    if (restoreFocus) popup?.anchor.focus();
    setPopup(null);
  }

  function pageActions(page: PageEntry, kind: "page" | "home-page") {
    const expanded =
      popup &&
      "id" in popup &&
      popup.id === page.doc_id &&
      (popup.kind === kind || (popup.kind === "move" && kind === "page"));
    return (
      <button
        type="button"
        className={`lyo-icon-btn ${kind === "page" ? "lyo-tree-menu" : "lyo-home-menu"}`}
        aria-label={`${pageTitle(page)} 的页面操作`}
        aria-haspopup="menu"
        aria-expanded={Boolean(expanded)}
        onClick={(event) =>
          setPopup(
            expanded
              ? null
              : { kind, id: page.doc_id, anchor: event.currentTarget },
          )
        }
      >
        <Icon name="more" size={14} />
      </button>
    );
  }

  return (
    <main
      className="lyo-workspace"
      data-theme={
        theme === "dark" || (theme === "system" && dark) ? "dark" : "light"
      }
      data-keyboard={android && keyboardInset > 0 ? "open" : undefined}
      style={
        android
          ? ({
              "--mobile-keyboard-inset": `${keyboardInset}px`,
            } as CSSProperties)
          : undefined
      }
      data-left={left ? "open" : "closed"}
      data-right={right ? "open" : "closed"}
    >
      <header className="lyo-top" data-scrolled={scrolled ? "true" : undefined}>
        <div className="lyo-nav-toggle">
          <button
            ref={leftToggleRef}
            className="lyo-icon-btn"
            type="button"
            aria-label="切换页面导航"
            aria-expanded={left}
            aria-controls="lyo-left"
            onClick={() => {
              setLeft(!left);
              if (android || !widePreference()) setRight(false);
            }}
          >
            <Icon name="sidebar-left" />
          </button>
        </div>
        <nav className="lyo-breadcrumbs" aria-label="面包屑">
          {panel === "trash" || !doc ? (
            <span className="lyo-crumb" aria-current="page">
              {panel === "trash" ? "回收站" : opening ? "正在打开…" : "主页"}
            </span>
          ) : (
            <>
              {crumbs.map((page, index) => {
                if (
                  hiddenCrumbs.length &&
                  index > 1 &&
                  index < crumbs.length - 1
                )
                  return null;
                return (
                  <span className="lyo-crumb-segment" key={page.doc_id}>
                    {index > 0 && <Icon name="chevron-right" size={12} />}
                    {hiddenCrumbs.length && index === 1 ? (
                      <button
                        className="lyo-crumb"
                        type="button"
                        aria-label="显示隐藏的祖先页面"
                        aria-haspopup="menu"
                        aria-expanded={popup?.kind === "crumbs"}
                        onClick={(event) =>
                          setPopup(
                            popup?.kind === "crumbs"
                              ? null
                              : { kind: "crumbs", anchor: event.currentTarget },
                          )
                        }
                      >
                        …
                      </button>
                    ) : (
                      <button
                        className="lyo-crumb"
                        type="button"
                        title={pageTitle(page)}
                        data-untitled={isUntitled(page)}
                        onClick={() => safely(openPage(page.doc_id))}
                      >
                        {pageTitle(page)}
                      </button>
                    )}
                  </span>
                );
              })}
              <span className="lyo-crumb-segment">
                {crumbs.length > 0 && <Icon name="chevron-right" size={12} />}
                <span
                  className="lyo-crumb"
                  aria-current="page"
                  title={pageTitle({ title })}
                  data-untitled={isUntitled({ title })}
                >
                  {pageTitle({ title })}
                </span>
              </span>
            </>
          )}
        </nav>
        <div className="lyo-top__drag" data-tauri-drag-region="" />
        <div className="lyo-tools">
          <button
            className="lyo-icon-btn"
            type="button"
            aria-label="历史版本"
            data-tooltip="历史版本"
            disabled={!doc}
            onClick={(event) => {
              event.currentTarget.focus();
              safely(showHistory());
            }}
          >
            <Icon name="history" />
            <span className="lyo-sr-only">历史版本</span>
          </button>
          <button
            ref={rightToggleRef}
            className="lyo-icon-btn"
            type="button"
            aria-label="切换大纲与反链"
            aria-expanded={right}
            aria-controls="lyo-right"
            onClick={() => {
              setRight(!right);
              if (android || !widePreference()) setLeft(false);
            }}
          >
            <Icon name="sidebar-right" />
          </button>
          <button
            className="lyo-icon-btn"
            type="button"
            aria-label="更多操作"
            data-tooltip="更多操作"
            aria-haspopup="menu"
            aria-expanded={popup?.kind === "tools" || popup?.kind === "theme"}
            onClick={(event) =>
              setPopup(
                popup?.kind === "tools" || popup?.kind === "theme"
                  ? null
                  : { kind: "tools", anchor: event.currentTarget },
              )
            }
          >
            <Icon name="more" />
          </button>
        </div>
      </header>
      <div className="lyo-columns">
        <nav
          id="lyo-left"
          className="lyo-left"
          aria-label="页面导航"
          hidden={!left}
        >
          <div className="lyo-left__head" data-tauri-drag-region="deep">
            <BrandMark />
            <span>Lyo</span>
          </div>
          <button
            ref={searchTriggerRef}
            className="lyo-search-trigger"
            type="button"
            onClick={(event) => {
              event.currentTarget.focus();
              setPanel("search");
            }}
          >
            <Icon name="search" /> 搜索页面{" "}
            <kbd className="lyo-kbd">{shortcutLabel(platform, "K")}</kbd>
          </button>
          <div className="lyo-left__scroll lyo-scroll">
            <button
              type="button"
              className="lyo-tree-row lyo-home-entry"
              data-active={(!doc && !opening && panel !== "trash") || undefined}
              aria-current={
                !doc && !opening && panel !== "trash" ? "page" : undefined
              }
              onClick={() => safely(showHome())}
            >
              <Icon name="home" /> 主页
            </button>
            {pinned.length > 0 && (
              <section>
                <h2>置顶</h2>
                {pinned.map((page) => (
                  <div
                    className="lyo-tree-row"
                    data-context-page={page.doc_id}
                    data-active={page.doc_id === docId || undefined}
                    key={page.doc_id}
                  >
                    <span
                      className="lyo-disclosure-spacer"
                      aria-hidden="true"
                    />
                    {navRow(page)}
                  </div>
                ))}
              </section>
            )}
            <section>
              <div className="lyo-section-heading">
                <h2>我的页面</h2>
                <button
                  className="lyo-icon-btn"
                  type="button"
                  aria-label="新建根页面"
                  onClick={() => safely(createPage(null))}
                >
                  <Icon name="plus" />
                </button>
              </div>
              <ul className="lyo-tree">{treeRows(null)}</ul>
            </section>
          </div>
          <div className="lyo-left__foot">
            <button
              type="button"
              className="lyo-tree-row lyo-trash-button"
              onClick={(event) => {
                event.currentTarget.focus();
                setPanel("trash");
                setTrashLoading(true);
                safely(
                  bridge
                    .purgeExpiredTrash(30)
                    .then(refresh)
                    .finally(() => setTrashLoading(false)),
                );
              }}
            >
              <Icon name="trash" /> <span>回收站</span>
              {trash.length > 0 && (
                <>
                  <span className="lyo-badge">{trash.length}</span>
                  <span className="lyo-sr-only"> ({trash.length})</span>
                </>
              )}
            </button>
          </div>
        </nav>
        <article
          ref={editorRoot}
          className="lyo-document lyo-scroll"
          onFocus={() => setEditorFocused(true)}
          onBlur={(event) => {
            if (
              !event.currentTarget.contains(event.relatedTarget as Node | null)
            )
              setEditorFocused(false);
          }}
        >
          {doc ? (
            <div className="lyo-document-body" data-width={width}>
              <input
                id="lyo-title"
                aria-label="页面标题"
                className="lyo-title"
                value={title}
                placeholder={untitledPageLabel}
                readOnly={doc.meta.read_only}
                onChange={(event) => setTitle(event.target.value)}
                onBlur={() => safely(saveTitle())}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing)
                    event.currentTarget.blur();
                }}
              />
              {doc.meta.read_only ? (
                <>
                  <p className="lyo-notice">
                    此页面使用新版文档格式。升级 Lyo 后可继续编辑。
                  </p>
                  <div className="lyo-static-page">{doc.meta.plain_text}</div>
                </>
              ) : (
                <Suspense
                  fallback={
                    preview ?? <LoadingSkeleton variant="document" lines={7} />
                  }
                >
                  <MemoEditor
                    key={doc.session}
                    docId={doc.meta.doc_id}
                    initialSnapshot={doc.bytes}
                    widthMode={width}
                    onLocalUpdate={saveBody}
                    onQueryPages={queryMentionPages}
                    onOutlineChange={setEditorOutline}
                    renderDiagram={diagramRenderer}
                    showContextMenu={showContextMenu}
                    attachments={attachments}
                    mobileEditorRef={android ? mobileEditor : null}
                  />
                </Suspense>
              )}
            </div>
          ) : opening ? (
            <div className="lyo-document-body">
              {preview ?? <LoadingSkeleton variant="document" lines={7} />}
            </div>
          ) : (
            <HomeView
              recent={recent}
              pinned={pinned}
              byId={byId}
              open={(id) => safely(openPage(id))}
              create={() => safely(createPage(null))}
              onImport={() => setPanel("transfer")}
              pageActions={(page) => pageActions(page, "home-page")}
            />
          )}
        </article>
        <aside
          id="lyo-right"
          ref={rightPanelRef}
          className="lyo-right lyo-scroll"
          aria-label="大纲与反向链接"
          aria-busy={opening}
          hidden={!right}
        >
          {opening ? (
            <LoadingSkeleton variant="panel" lines={8} />
          ) : (
            <>
              <section>
                <h2>文档大纲</h2>
                {visibleOutline.length ? (
                  <ol className="lyo-outline">
                    {visibleOutline.map((item, index) => (
                      <li
                        key={`${item.anchor_id}-${index}`}
                        data-level={Math.min(item.level - outlineMinLevel, 2)}
                      >
                        <button
                          type="button"
                          aria-current={
                            index === activeHeading ? "location" : undefined
                          }
                          onClick={() => selectHeading(index)}
                        >
                          {item.title}
                        </button>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="lyo-muted">添加标题后可快速跳转。</p>
                )}
              </section>
              <section>
                <h2>反向链接</h2>
                {links.length ? (
                  links.map((link) => (
                    <button
                      className="lyo-link lyo-backlink"
                      type="button"
                      key={`${link.source_doc_id}-${link.anchor}`}
                      onClick={() => safely(openPage(link.source_doc_id))}
                    >
                      <strong
                        data-untitled={isUntitled({ title: link.source_title })}
                      >
                        {pageTitle({ title: link.source_title })}
                      </strong>
                      <span>{link.snippet}</span>
                    </button>
                  ))
                ) : (
                  <p className="lyo-muted">暂无页面链接到这里。</p>
                )}
              </section>
            </>
          )}
        </aside>
        {(left || right) && (
          <button
            className="lyo-mobile-scrim"
            type="button"
            aria-label="关闭侧栏"
            onClick={() => {
              setLeft(false);
              setRight(false);
            }}
          />
        )}
      </div>
      <footer className="lyo-status">
        <button
          type="button"
          className="lyo-sync-pill"
          data-state={syncState}
          aria-live="polite"
          aria-label={syncLabel}
          title={syncTitle}
          onClick={(event) => {
            event.currentTarget.focus();
            setPanel("backup");
          }}
        >
          <span className="lyo-status-dot" />
          {syncText}
        </button>
        {lastActivity && (
          <span className="lyo-status__times">
            {lastActivity.label} · {activityDate(lastActivity.time)}
          </span>
        )}
      </footer>
      {android && (
        <nav className="lyo-mobile-bar" aria-label="移动导航">
          <button
            type="button"
            aria-expanded={left}
            aria-controls="lyo-left"
            onClick={() => {
              setLeft(!left);
              setRight(false);
            }}
          >
            <Icon name="sidebar-left" />
            页面
          </button>
          <button type="button" onClick={() => setPanel("search")}>
            <Icon name="search" />
            搜索
          </button>
          <button
            type="button"
            onClick={() => {
              setCaptureError("");
              setPanel("capture");
            }}
          >
            <Icon name="plus" />
            速记
          </button>
          <button
            type="button"
            className="lyo-sync-pill"
            data-state={syncState}
            title={syncLabel}
            onClick={() => setPanel("backup")}
          >
            <span className="lyo-status-dot" />
            同步
          </button>
        </nav>
      )}
      {android &&
        doc &&
        !doc.meta.read_only &&
        !panel &&
        (keyboardInset > 0 || editorFocused) && (
          <fieldset className="lyo-mobile-format-bar" aria-label="编辑格式">
            {(
              [
                ["h2", "H2"],
                ["task", "待办"],
                ["list", "列表"],
                ["code", "代码"],
                ["undo", "撤销"],
                ["dismiss", "收起键盘"],
              ] as const
            ).map(([action, label]) => (
              <button
                key={action}
                type="button"
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => mobileEditor.current?.act(action)}
              >
                {label}
              </button>
            ))}
          </fieldset>
        )}
      {android && panel === "capture" && (
        <Dialog
          label="速记"
          close={() => {
            if (!capturing) setPanel(null);
          }}
        >
          <form className="lyo-quick-capture" onSubmit={submitCapture}>
            <label>
              标题（选填）
              <input name="title" maxLength={120} />
            </label>
            <label>
              正文或链接
              <textarea name="body" rows={4} />
            </label>
            {captureError && <p role="alert">{captureError}</p>}
            <button
              type="submit"
              className="lyo-btn"
              data-variant="primary"
              disabled={capturing}
            >
              保存到收集箱
            </button>
          </form>
        </Dialog>
      )}
      {(error ||
        captureNotice ||
        downloadedAttachment ||
        bulkAlerts.some((alert) => !alert.dismissed)) && (
        <div className="lyo-toast-region">
          {error && (
            <div className="lyo-toast" data-tone="danger" role="alert">
              <Icon name="alert" />
              <span>{error}</span>
              <button
                type="button"
                className="lyo-icon-btn"
                aria-label="关闭提示"
                onClick={() => setError("")}
              >
                <Icon name="close" />
              </button>
            </div>
          )}
          {captureNotice && (
            <div className="lyo-toast" data-tone="success" role="status">
              <span>已保存到收集箱</span>
              <button
                type="button"
                className="lyo-icon-btn"
                aria-label="关闭收集箱提示"
                onClick={() => setCaptureNotice(false)}
              >
                <Icon name="close" />
              </button>
            </div>
          )}
          {downloadedAttachment && (
            <div className="lyo-toast" data-tone="success" role="status">
              <Icon name="check-circle" />
              <span>已保存到「下载」</span>
              {!android && (
                <button
                  type="button"
                  className="lyo-btn"
                  data-variant="ghost"
                  onClick={() =>
                    safely(
                      bridge.revealAttachment(
                        downloadedAttachment.sha256,
                        downloadedAttachment.name,
                        downloadedAttachment.path,
                      ),
                    )
                  }
                >
                  在 Finder 中显示
                </button>
              )}
              <button
                type="button"
                className="lyo-icon-btn"
                aria-label="关闭下载提示"
                onClick={() => setDownloadedAttachment(null)}
              >
                <Icon name="close" />
              </button>
            </div>
          )}
          {bulkAlerts
            .filter((alert) => !alert.dismissed)
            .map((alert) => (
              <div
                className="lyo-toast"
                data-tone="warning"
                role="status"
                key={alert.alert_id}
              >
                <Icon name="alert" />
                <span>
                  检测到大批量删除，影响 {alert.deleted_pages} 个页面、
                  {alert.chars_removed} 个字。
                </span>
                <button
                  type="button"
                  className="lyo-btn"
                  data-variant="primary"
                  onClick={() =>
                    safely(
                      bridge.undoBulkDeleteAlert(alert.alert_id).then(refresh),
                    )
                  }
                >
                  一键撤销恢复
                </button>
                <button
                  type="button"
                  className="lyo-btn"
                  data-variant="ghost"
                  onClick={() =>
                    safely(
                      bridge
                        .dismissBulkDeleteAlert(alert.alert_id)
                        .then(refresh),
                    )
                  }
                >
                  忽略
                </button>
              </div>
            ))}
        </div>
      )}
      {panel === "search" && (
        <SearchDialog
          search={queryPages}
          recent={recent.slice(0, 8)}
          close={() => setPanel(null)}
          select={(id) => {
            setPanel(null);
            safely(openPage(id));
          }}
        />
      )}
      {deleteRequest && (
        <Dialog
          label="移入回收站"
          close={() => {
            if (!deleting) setDeleteRequest(null);
          }}
          footer={
            <>
              <button
                type="button"
                className="lyo-btn"
                data-variant="ghost"
                disabled={deleting}
                onClick={() => setDeleteRequest(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="lyo-btn"
                data-variant="secondary"
                disabled={deleting}
                onClick={() =>
                  safely(confirmDelete(deleteRequest.page.doc_id, false))
                }
              >
                仅删除此页面
              </button>
              <button
                type="button"
                className="lyo-btn"
                data-variant="danger"
                disabled={deleting}
                onClick={() =>
                  safely(confirmDelete(deleteRequest.page.doc_id, true))
                }
              >
                连同子页面一起删除
              </button>
            </>
          }
        >
          <p>
            “
            <span data-untitled={isUntitled(deleteRequest.page)}>
              {pageTitle(deleteRequest.page)}
            </span>
            ”下有 {deleteRequest.count} 个子页面。
          </p>
          <p className="lyo-muted">仅删除此页面时，子页面会上移一级。</p>
        </Dialog>
      )}
      {panel === "trash" && (
        <Dialog label="回收站" variant="drawer" close={() => setPanel(null)}>
          {trashLoading ? (
            <LoadingSkeleton variant="dialog" lines={8} />
          ) : trash.length ? (
            trashGroups(trash, pages).map(({ page, group }) => (
              <div className="lyo-record" key={page.doc_id}>
                <Icon name="doc" />
                <div>
                  <strong data-untitled={isUntitled(page)}>
                    {pageTitle(page)}
                  </strong>
                  {group && (
                    <span className="lyo-badge">含 {group.count} 个子页面</span>
                  )}
                  {(page.edited_after_delete || group?.edited) && (
                    <span className="lyo-badge" data-tone="warning">
                      删除后有修改
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="lyo-btn"
                  data-variant="ghost"
                  onClick={() =>
                    safely(bridge.restorePage(page.doc_id).then(refresh))
                  }
                >
                  <Icon name="restore" />
                  恢复
                </button>
              </div>
            ))
          ) : (
            <div className="lyo-overlay-empty">
              <Icon name="trash" size={32} />
              <p className="lyo-muted">回收站为空。</p>
            </div>
          )}
        </Dialog>
      )}
      {panel === "transfer" && (
        <Dialog
          label="导入与导出"
          subtitle="所有文件仅在本机读写"
          close={() => setPanel(null)}
        >
          <section className="lyo-card lyo-transfer-section">
            <div className="lyo-card__head">
              <Icon name="export" />
              <h3>导出</h3>
            </div>
            <label className="lyo-transfer-field">
              导出路径
              <input
                aria-label="导出路径"
                value={transferPath}
                placeholder="默认导出目录"
                onChange={(event) => setTransferPath(event.target.value)}
              />
            </label>
            <p className="lyo-muted">
              Markdown 使用目录路径。PDF 可输入 .pdf
              文件路径，也可输入目录并按页面标题生成文件名。
            </p>
            <div className="lyo-tiles">
              <button
                className="lyo-tile"
                type="button"
                disabled={!doc}
                aria-describedby="lyo-export-md-desc"
                onClick={() => safely(exportMarkdown(false))}
              >
                <Icon name="doc" />
                当前页 Markdown
              </button>
              <button
                className="lyo-tile"
                type="button"
                disabled={!doc}
                aria-describedby="lyo-export-tree-desc"
                onClick={() => safely(exportMarkdown(true))}
              >
                <Icon name="outline" />
                页面树 Markdown
              </button>
              <button
                className="lyo-tile"
                type="button"
                disabled={!doc}
                aria-describedby="lyo-export-pdf-desc"
                onClick={() => safely(exportPdf())}
              >
                <Icon name="export" />
                当前页 PDF
              </button>
            </div>
            <div className="lyo-tiles__desc">
              <span id="lyo-export-md-desc">.md + 附件</span>
              <span id="lyo-export-tree-desc">含所有子页面</span>
              <span id="lyo-export-pdf-desc">排版后的 PDF</span>
            </div>
            {!doc && <p className="lyo-muted">打开页面后可导出当前内容。</p>}
          </section>
          <section className="lyo-card lyo-transfer-section">
            <div className="lyo-card__head">
              <Icon name="import" />
              <h3>导入</h3>
            </div>
            <div className="lyo-inline-field">
              <label className="lyo-transfer-field">
                Markdown 文件、目录或 ZIP 路径
                <input
                  aria-label="Markdown 导入路径"
                  value={importPath}
                  placeholder="输入 .md、目录或 .zip 路径"
                  onChange={(event) => setImportPath(event.target.value)}
                />
              </label>
              <button
                type="button"
                className="lyo-btn"
                data-variant="secondary"
                disabled={busy || !importPath.trim()}
                onClick={() => safely(importMarkdown())}
              >
                导入 Markdown
              </button>
            </div>
            <div className="lyo-inline-field">
              <label className="lyo-transfer-field">
                wolai 导出路径
                <input
                  aria-label="wolai 导出路径"
                  value={wolaiPath}
                  placeholder="输入目录、.zip 或 .json 路径"
                  onChange={(event) => setWolaiPath(event.target.value)}
                />
              </label>
              <button
                type="button"
                className="lyo-btn"
                data-variant="secondary"
                disabled={busy || !wolaiPath.trim()}
                onClick={() => confirm(importWolai)}
              >
                导入 wolai
              </button>
            </div>
          </section>
          {transferResult && <TransferSummary result={transferResult} />}
        </Dialog>
      )}
      {panel === "history" && docId && (
        <Dialog
          label="历史版本"
          variant="drawer"
          actions={
            <button
              className="lyo-btn"
              data-variant="secondary"
              type="button"
              disabled={doc.meta.read_only || busy}
              onClick={() =>
                confirm(async () => {
                  await saves.current?.queue.flush();
                  await bridge.createRevision(docId, "manual");
                  setRevisions(
                    (await bridge.listRevisions(docId)).slice(0, 200),
                  );
                })
              }
            >
              <Icon name="history" />
              创建版本
            </button>
          }
          {...(selectedRevision
            ? {
                footer: (
                  <>
                    <span>
                      {clock(
                        revisions.find(
                          (item) => item.rev_id === selectedRevision,
                        )?.created_at,
                      )}
                    </span>
                    <button
                      type="button"
                      className="lyo-btn"
                      data-variant="primary"
                      disabled={doc.meta.read_only || busy}
                      onClick={() => confirm(restoreRevision)}
                    >
                      恢复此版本
                    </button>
                  </>
                ),
              }
            : {})}
          close={() => setPanel(null)}
        >
          {historyLoading ? (
            <LoadingSkeleton variant="dialog" lines={7} />
          ) : (
            <ol className="lyo-revisions">
              {revisions.map((rev) => (
                <li key={rev.rev_id}>
                  <button
                    type="button"
                    aria-pressed={selectedRevision === rev.rev_id}
                    onClick={() =>
                      confirm(async () => {
                        setDiff(await bridge.diffRevision(docId, rev.rev_id));
                        setSelectedRevision(rev.rev_id);
                      })
                    }
                    disabled={busy}
                  >
                    {clock(rev.created_at)}{" "}
                    <span>
                      {rev.reason === "pre_restore"
                        ? "恢复前"
                        : rev.reason === "manual"
                          ? "手动版本"
                          : rev.reason === "auto"
                            ? "自动版本"
                            : rev.reason}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          )}
          {selectedRevision && (
            <>
              <h3>与当前正文对比</h3>
              <div className="lyo-diff">
                {diff.map(({ kind, text }, index) => (
                  <p data-kind={kind} key={index}>
                    <span aria-hidden="true">
                      {kind === "added" ? "+" : kind === "removed" ? "−" : " "}
                    </span>
                    {text}
                  </p>
                ))}
              </div>
            </>
          )}
          {!historyLoading && !revisions.length && (
            <div className="lyo-overlay-empty">
              <Icon name="history" size={32} />
              <p>
                尚无历史版本。保存后每小时最多生成一个自动版本，也可手动创建。
              </p>
            </div>
          )}
          {error && (
            <p role="alert" className="lyo-notice">
              {error}
            </p>
          )}
        </Dialog>
      )}
      {panel === "backup" && (
        <SyncDialog
          platform={platform}
          bridge={bridge}
          status={status}
          syncConfig={syncConfig}
          syncLabel={syncLabel}
          syncState={syncState}
          syncTitle={syncTitle}
          syncRun={syncRun}
          loading={!statusLoaded}
          autoSyncEnabled={autoSyncEnabled}
          setAutoSyncEnabled={setAutoSyncEnabled}
          busy={busy}
          error={error}
          confirm={confirm}
          refresh={refresh}
          setSyncConfig={setSyncConfig}
          runSync={runSync}
          setError={setError}
          close={() => setPanel(null)}
        />
      )}
      <div className="lyo-layer">
        {popup && (menuPage || !("id" in popup)) && (
          <WorkspaceMenu
            key={popup.kind === "theme" ? "tools" : popup.kind}
            anchor={popup.anchor}
            label={
              popup.kind === "tools" || popup.kind === "theme"
                ? "更多操作"
                : popup.kind === "crumbs"
                  ? "祖先页面"
                  : popup.kind === "move"
                    ? "移动页面"
                    : "页面操作"
            }
            close={closePopup}
            wide={popup.kind === "move"}
            isDialog={popup.kind === "move"}
          >
            {(popup.kind === "tools" || popup.kind === "theme") && (
              <>
                <MenuItem
                  icon="palette"
                  submenu={popup.kind === "theme"}
                  onSelect={(event) =>
                    setPopup(
                      popup.kind === "theme"
                        ? { kind: "tools", anchor: popup.anchor }
                        : {
                            kind: "theme",
                            anchor: popup.anchor,
                            submenu: event.currentTarget,
                          },
                    )
                  }
                >
                  外观
                </MenuItem>
                <MenuItem
                  icon="width"
                  checked={width === "wide"}
                  onSelect={() => {
                    setWidth(width === "wide" ? "standard" : "wide");
                    closePopup(true);
                  }}
                >
                  全宽页面
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  icon="transfer"
                  onSelect={() => {
                    closePopup(true);
                    setPanel("transfer");
                  }}
                >
                  导入与导出…
                </MenuItem>
              </>
            )}
            {popup.kind === "crumbs" &&
              hiddenCrumbs.map((page) => (
                <MenuItem
                  key={page.doc_id}
                  icon="doc"
                  onSelect={() => {
                    closePopup(true);
                    safely(openPage(page.doc_id));
                  }}
                >
                  <span data-untitled={isUntitled(page)}>
                    {pageTitle(page)}
                  </span>
                </MenuItem>
              ))}
            {menuPage &&
              (popup.kind === "page" || popup.kind === "home-page") &&
              pageMenuItems(menuPage, popup.kind, popup.anchor).map((item) =>
                !("run" in item) ? (
                  <MenuSeparator key={item.id} />
                ) : (
                  <MenuItem
                    key={item.id}
                    icon={item.icon}
                    danger={Boolean(item.danger)}
                    onSelect={item.run}
                  >
                    {item.label}
                  </MenuItem>
                ),
              )}
            {menuPage && popup.kind === "move" && moveExcluded && (
              <>
                <MenuItem
                  icon="chevron-left"
                  inDialog
                  onSelect={() =>
                    setPopup({
                      kind: "page",
                      id: menuPage.doc_id,
                      anchor: popup.anchor,
                    })
                  }
                >
                  返回
                </MenuItem>
                <select
                  className="lyo-select"
                  aria-label="移动到"
                  value={menuPage.parent_id ?? ""}
                  onChange={(event) => {
                    const parentId = event.target.value || null;
                    if (parentId && moveExcluded.has(parentId)) {
                      setError("不能移动到自身或子页面下");
                      closePopup(true);
                      return;
                    }
                    const siblingCount = pages.filter(
                      (item) =>
                        item.parent_id === parentId &&
                        item.doc_id !== menuPage.doc_id,
                    ).length;
                    closePopup(true);
                    safely(
                      bridge
                        .movePage(menuPage.doc_id, parentId, siblingCount)
                        .then(refresh),
                    );
                  }}
                >
                  <option value="">顶层（我的页面）</option>
                  {moveOptions(tree, moveExcluded).map(({ page, depth }) => (
                    <option
                      value={page.doc_id}
                      key={page.doc_id}
                      data-untitled={isUntitled(page)}
                    >
                      {"\u00a0\u00a0".repeat(depth)}
                      {pageTitle(page)}
                    </option>
                  ))}
                </select>
              </>
            )}
          </WorkspaceMenu>
        )}
        {popup?.kind === "theme" && (
          <WorkspaceMenu
            label="外观"
            anchor={popup.submenu}
            close={closePopup}
            back={() => {
              popup.submenu.focus();
              setPopup({ kind: "tools", anchor: popup.anchor });
            }}
          >
            {themes.map(({ value, label, icon }) => (
              <MenuItem
                key={value}
                icon={icon}
                radio
                checked={theme === value}
                onSelect={() => {
                  setTheme(value);
                  closePopup(true);
                }}
              >
                {label}
              </MenuItem>
            ))}
          </WorkspaceMenu>
        )}
      </div>
    </main>
  );
}

function MenuItem({
  icon,
  children,
  onSelect,
  checked,
  radio,
  submenu,
  danger,
  inDialog,
}: {
  icon: IconName;
  children: ReactNode;
  onSelect: (event: MouseEvent<HTMLButtonElement>) => void;
  checked?: boolean;
  radio?: boolean;
  submenu?: boolean;
  danger?: boolean;
  inDialog?: boolean;
}) {
  const role = inDialog
    ? undefined
    : radio
      ? "menuitemradio"
      : checked === undefined
        ? "menuitem"
        : "menuitemcheckbox";
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: only menuitemcheckbox and menuitemradio receive a checked state.
    <button
      className="lyo-menu-item"
      type="button"
      role={role}
      tabIndex={role ? -1 : undefined}
      aria-checked={checked}
      aria-haspopup={submenu === undefined ? undefined : "menu"}
      aria-expanded={submenu}
      data-tone={danger ? "danger" : undefined}
      onClick={onSelect}
    >
      <Icon name={icon} />
      <span>{children}</span>
      {checked && (
        <Icon name="check" size={14} className="lyo-menu-item__end" />
      )}
      {submenu !== undefined && (
        <Icon name="chevron-right" size={12} className="lyo-menu-item__end" />
      )}
    </button>
  );
}

function MenuSeparator() {
  // biome-ignore lint/a11y/useSemanticElements: retain the menu separator role.
  return <div className="lyo-menu-separator" role="separator" />;
}

function WorkspaceMenu({
  anchor,
  label,
  children,
  close,
  back,
  wide,
  isDialog,
}: {
  anchor: HTMLButtonElement;
  label: string;
  children: ReactNode;
  close: (restoreFocus: boolean) => void;
  back?: (() => void) | undefined;
  wide?: boolean;
  isDialog?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const dismiss = useRef(close);
  dismiss.current = close;

  const isSubmenu = Boolean(back);
  useLayoutEffect(() => {
    const menu = root.current;
    if (!menu) return;
    const position = () => {
      const gap = 4;
      const margin = 8;
      const rect = anchor.getBoundingClientRect();
      const { innerWidth, innerHeight } = window;
      let x: number;
      let y: number;
      if (isSubmenu) {
        x =
          rect.right + gap + menu.offsetWidth <= innerWidth - margin
            ? rect.right + gap
            : rect.left - gap - menu.offsetWidth;
        y = rect.top;
      } else {
        x =
          rect.left + menu.offsetWidth <= innerWidth - margin
            ? rect.left
            : rect.right - menu.offsetWidth;
        y =
          rect.bottom + gap + menu.offsetHeight <= innerHeight - margin
            ? rect.bottom + gap
            : rect.top - gap - menu.offsetHeight;
      }
      menu.style.left = `${Math.max(margin, Math.min(x, innerWidth - menu.offsetWidth - margin))}px`;
      menu.style.top = `${Math.max(margin, Math.min(y, innerHeight - menu.offsetHeight - margin))}px`;
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        !menu.parentElement?.contains(target) &&
        !anchor.contains(target)
      ) {
        dismiss.current(false);
      }
    };
    position();
    menu.querySelector("button")?.focus();
    window.addEventListener("resize", position);
    document.addEventListener("scroll", position, true);
    if (!isSubmenu) document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("resize", position);
      document.removeEventListener("scroll", position, true);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [anchor, isSubmenu]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the menu handles keyboard navigation for its items.
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the menu and dialog both require an accessible name.
    <div
      ref={root}
      className="lyo-menu lyo-popover lyo-page-actions lyo-scroll"
      data-wide={wide || undefined}
      role={isDialog ? "dialog" : "menu"}
      aria-label={label}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape" || (back && event.key === "ArrowLeft")) {
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "ArrowLeft" && back) back();
          else close(true);
          return;
        }
        if (isDialog) return;
        if (event.key === "Tab") {
          close(true);
          return;
        }
        const items = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>("button"),
        );
        const current = items.indexOf(event.target as HTMLButtonElement);
        const item = items[current];
        if (event.key === "ArrowRight" && item?.hasAttribute("aria-haspopup")) {
          event.preventDefault();
          item.click();
          return;
        }
        let next: number;
        switch (event.key) {
          case "ArrowDown":
            next = (current + 1) % items.length;
            break;
          case "ArrowUp":
            next = (current - 1 + items.length) % items.length;
            break;
          case "Home":
            next = 0;
            break;
          case "End":
            next = items.length - 1;
            break;
          default:
            return;
        }
        event.preventDefault();
        items[next]?.focus();
      }}
    >
      {children}
    </div>
  );
}

function TransferSummary({ result }: { result: TransferResult }) {
  const warning =
    result.kind === "import" &&
    (result.summary.skipped_files.length > 0 ||
      result.summary.warnings.length > 0);
  return (
    <section
      className="lyo-transfer-result"
      data-tone={warning ? "warning" : "success"}
      aria-live="polite"
    >
      <h3>操作结果</h3>
      {result.kind === "markdown" && (
        <dl>
          <dt>类型</dt>
          <dd>Markdown 导出</dd>
          <dt>导出页面</dt>
          <dd>{result.summary.exported_pages}</dd>
          <dt>导出附件</dt>
          <dd>{result.summary.exported_assets}</dd>
          <dt>输出文件</dt>
          <dd>
            {result.summary.output_files.length ? (
              <ul>
                {result.summary.output_files.map((file) => (
                  <li key={file}>{file}</li>
                ))}
              </ul>
            ) : (
              "无"
            )}
          </dd>
        </dl>
      )}
      {result.kind === "pdf" && (
        <dl>
          <dt>类型</dt>
          <dd>PDF 导出</dd>
          <dt>输出文件</dt>
          <dd>{result.summary.output_path}</dd>
          <dt>写入字节</dt>
          <dd>{result.summary.bytes_written}</dd>
          <dt>耗时</dt>
          <dd>{result.summary.elapsed_ms} ms</dd>
          <dt>图表</dt>
          <dd>{result.summary.embedded_diagrams}</dd>
          <dt>图片</dt>
          <dd>{result.summary.embedded_images}</dd>
        </dl>
      )}
      {result.kind === "import" && (
        <dl>
          <dt>类型</dt>
          <dd>Markdown 导入</dd>
          <dt>导入页面</dt>
          <dd>{result.summary.imported_pages}</dd>
          <dt>导入附件</dt>
          <dd>{result.summary.imported_blobs}</dd>
          <dt>新页面 ID</dt>
          <dd>
            {result.summary.created_doc_ids.length
              ? result.summary.created_doc_ids.join("、")
              : "无"}
          </dd>
          <dt>跳过文件</dt>
          <dd>
            {result.summary.skipped_files.length
              ? result.summary.skipped_files.join("、")
              : "无"}
          </dd>
          <dt>提示</dt>
          <dd>
            {result.summary.warnings.length
              ? result.summary.warnings.join("、")
              : "无"}
          </dd>
        </dl>
      )}
    </section>
  );
}

function SyncDialog({
  platform,
  bridge,
  status,
  syncConfig,
  syncLabel,
  syncState,
  syncTitle,
  syncRun,
  loading,
  autoSyncEnabled,
  setAutoSyncEnabled,
  busy,
  error,
  confirm,
  refresh,
  setSyncConfig,
  runSync,
  setError,
  close,
}: {
  platform: Platform;
  bridge: LyoHostBridge;
  status: VaultStatus | null;
  syncConfig: SyncConfigView | null;
  syncLabel: string;
  syncState: string;
  syncTitle: string | undefined;
  syncRun: SyncRunSummary | null;
  loading: boolean;
  autoSyncEnabled: boolean;
  setAutoSyncEnabled: (value: boolean) => void;
  busy: boolean;
  error: string;
  confirm: (operation: () => Promise<void>) => void;
  refresh: () => Promise<unknown>;
  setSyncConfig: (value: SyncConfigView) => void;
  runSync: () => Promise<void>;
  setError: (value: string) => void;
  close: () => void;
}) {
  const [tab, setTab] = useState(0);
  const [otherKoofrAccount, setOtherKoofrAccount] = useState(false);
  const useSavedKoofrAccount =
    syncConfig?.koofr_configured && !otherKoofrAccount;
  const pair = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    confirm(async () => {
      setSyncConfig(
        await bridge.pairVps(
          String(fields.get("vpsUrl") ?? ""),
          String(fields.get("pairingCode") ?? ""),
          String(fields.get("deviceName") ?? ""),
        ),
      );
    });
  };
  const saveKoofr = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    confirm(async () => {
      setSyncConfig(
        await bridge.saveKoofrSyncConfig(
          String(fields.get("koofrUsername") ?? ""),
          String(fields.get("koofrPassword") ?? ""),
          String(fields.get("koofrWorkspace") ?? ""),
          String(fields.get("koofrWebdav") ?? "") || null,
        ),
      );
    });
  };
  return (
    <Dialog
      label="同步与备份"
      subtitle="本地优先：数据始终先写入本机，再同步到 VPS 与 Koofr"
      size="lg"
      close={close}
    >
      {error && (
        <p className="lyo-notice" role="alert">
          <Icon name="alert" />
          {error}
          <button
            type="button"
            className="lyo-icon-btn"
            aria-label="关闭提示"
            onClick={() => setError("")}
          >
            <Icon name="close" />
          </button>
        </p>
      )}
      <Tabs
        labels={["状态与同步", "VPS 服务器", "Koofr 容灾备份"]}
        label="同步与备份设置"
        prefix="sync"
        tab={tab}
        select={setTab}
      />
      <div
        role="tabpanel"
        id="sync-panel-0"
        aria-labelledby="sync-tab-0"
        hidden={tab !== 0}
      >
        {loading ? (
          <LoadingSkeleton variant="dialog" lines={7} />
        ) : (
          <div className="lyo-sync-hero lyo-card">
            <span className="lyo-sync-hero__icon" data-state={syncState}>
              <Icon
                name={
                  syncState === "synced"
                    ? "check-circle"
                    : syncState === "error" || syncState === "readonly"
                      ? "alert"
                      : "sync"
                }
              />
            </span>
            <div>
              <strong title={syncTitle}>{syncLabel}</strong>
              <span>最后同步 {clock(status?.last_sync_at)}</span>
            </div>
            <button
              className="lyo-btn"
              data-variant="primary"
              data-size="lg"
              type="button"
              disabled={busy}
              onClick={() => confirm(runSync)}
            >
              <Icon name="sync" />
              立即双向同步
            </button>
          </div>
        )}
        <button
          type="button"
          className="lyo-btn"
          data-variant="ghost"
          aria-pressed={autoSyncEnabled}
          onClick={() => setAutoSyncEnabled(!autoSyncEnabled)}
        >
          自动同步：{autoSyncEnabled ? "开启" : "关闭"}
        </button>
        {!syncConfig?.vps_paired && syncState !== "readonly" && (
          <p className="lyo-banner">
            尚未配对 VPS，当前仅本机保存。{" "}
            <button
              type="button"
              className="lyo-btn"
              data-variant="ghost"
              onClick={() => {
                setTab(1);
                queueMicrotask(() =>
                  document
                    .querySelector<HTMLInputElement>('input[name="vpsUrl"]')
                    ?.focus(),
                );
              }}
            >
              前往配对 VPS
            </button>
          </p>
        )}
        <dl className="lyo-status-details lyo-kv-grid">
          {[
            ["同步", syncLabel],
            ["最后同步", clock(status?.last_sync_at)],
            ["本地快照", clock(status?.last_snapshot_at)],
            ["Koofr 备份", clock(status?.last_backup_at)],
            ["VPS", status?.vps_healthy ? "正常" : "未连接"],
            ["设备", status?.device_id ?? "未知"],
          ].map(([dt, dd]) => (
            <div key={dt}>
              <dt>{dt}</dt>
              <dd>
                {dt === "设备" ? (
                  <>
                    <span
                      className="lyo-mono-value"
                      title={status?.device_id ?? undefined}
                    >
                      {dd}
                    </span>
                    <button
                      type="button"
                      className="lyo-icon-btn"
                      aria-label="复制设备 ID"
                      onClick={() => {
                        const id = status?.device_id ?? "";
                        void navigator.clipboard
                          ?.writeText?.(id)
                          .catch(() => {});
                      }}
                    >
                      <Icon name="copy" />
                    </button>
                  </>
                ) : (
                  dd
                )}
              </dd>
            </div>
          ))}
        </dl>
        <div className="lyo-sync-actions">
          <button
            type="button"
            className="lyo-btn"
            data-variant="secondary"
            disabled={busy}
            onClick={() =>
              confirm(async () => {
                await bridge.createLocalSnapshot();
                await refresh();
              })
            }
          >
            <Icon name="camera" />
            立即本地快照
          </button>
          {syncRun && (
            <p className="lyo-notice" role="status">
              {syncRun.detail}，VPS {syncRun.vps_healthy ? "正常" : "不可用"}
              ，Koofr {syncRun.koofr_healthy ? "正常" : "不可用"}，已推送{" "}
              {syncRun.pushed}，已拉取 {syncRun.pulled}
              {syncRun.read_only ? "，当前只读" : ""}
            </p>
          )}
        </div>
      </div>
      <div
        role="tabpanel"
        id="sync-panel-1"
        aria-labelledby="sync-tab-1"
        hidden={tab !== 1}
      >
        <p
          className="lyo-banner"
          data-tone={syncConfig?.vps_paired ? "success" : "info"}
        >
          {syncConfig?.vps_paired
            ? `已配对：${syncConfig.vps_url ?? ""}`
            : "未配对：在服务器端用 CLI 生成一次性配对码后填写"}
        </p>
        <form className="lyo-backup-form" onSubmit={pair}>
          <div className="lyo-form-grid">
            <label className="lyo-field--full">
              VPS 地址
              <input
                name="vpsUrl"
                placeholder="https://sync.lyo.local"
                defaultValue={syncConfig?.vps_url ?? ""}
              />
            </label>
            <label>
              CLI 配对码
              <input name="pairingCode" type="password" autoComplete="off" />
            </label>
            <label>
              设备名
              <input
                name="deviceName"
                defaultValue={defaultDeviceName(platform)}
              />
            </label>
            <div className="lyo-form-actions">
              <button
                className="lyo-btn"
                data-variant="primary"
                type="submit"
                disabled={busy}
              >
                配对 VPS
              </button>
            </div>
          </div>
        </form>
      </div>
      <div
        role="tabpanel"
        id="sync-panel-2"
        aria-labelledby="sync-tab-2"
        hidden={tab !== 2}
      >
        <section className="lyo-card">
          <h3>同步配置</h3>
          <p className="lyo-muted">用于 Koofr 增量同步</p>
          <form className="lyo-backup-form" onSubmit={saveKoofr}>
            <div className="lyo-form-grid">
              <label>
                Koofr 用户名
                <input
                  name="koofrUsername"
                  type="email"
                  defaultValue={syncConfig?.koofr_username ?? ""}
                />
              </label>
              <label>
                Koofr 应用密码
                <input
                  name="koofrPassword"
                  type="password"
                  autoComplete="off"
                />
              </label>
              <label>
                工作区 ID
                <input
                  name="koofrWorkspace"
                  defaultValue={syncConfig?.workspace_id ?? ""}
                />
              </label>
              <label>
                WebDAV 地址
                <input
                  name="koofrWebdav"
                  placeholder="可选"
                  defaultValue={syncConfig?.koofr_webdav_url ?? ""}
                />
              </label>
              <div className="lyo-form-actions">
                <button
                  className="lyo-btn"
                  data-variant="primary"
                  type="submit"
                  disabled={busy}
                >
                  保存 Koofr 配置
                </button>
              </div>
            </div>
          </form>
        </section>
        <section className="lyo-card">
          <h3>上传本地快照</h3>
          <p className="lyo-muted">
            最近快照：{clock(status?.last_snapshot_at)}
          </p>
          <form
            className="lyo-backup-form"
            onSubmit={(event) => {
              event.preventDefault();
              const fields = new FormData(event.currentTarget);
              confirm(async () => {
                await bridge.uploadSnapshotToKoofr(
                  useSavedKoofrAccount
                    ? undefined
                    : {
                        username: String(fields.get("username") ?? ""),
                        password: String(fields.get("password") ?? ""),
                      },
                );
                await refresh();
              });
            }}
          >
            {syncConfig?.koofr_configured && (
              <>
                {useSavedKoofrAccount && (
                  <p>将使用已保存的 Koofr 账号 {syncConfig.koofr_username}</p>
                )}
                <button
                  className="lyo-btn"
                  data-variant="ghost"
                  type="button"
                  aria-expanded={otherKoofrAccount}
                  onClick={() => setOtherKoofrAccount((open) => !open)}
                >
                  使用其他账号
                </button>
              </>
            )}
            <div className="lyo-form-grid">
              {!useSavedKoofrAccount && (
                <>
                  <label>
                    Koofr 用户名
                    <input name="username" type="email" required />
                  </label>
                  <label>
                    Koofr 应用密码
                    <input name="password" type="password" required />
                  </label>
                </>
              )}
              <div className="lyo-form-actions">
                <button
                  className="lyo-btn"
                  data-variant="primary"
                  type="submit"
                  disabled={busy || status?.last_snapshot_at == null}
                >
                  上传快照到 Koofr
                </button>
              </div>
            </div>
          </form>
        </section>
      </div>
    </Dialog>
  );
}

function Dialog({
  label,
  close,
  children,
  variant = "dialog",
  size = "md",
  subtitle,
  actions,
  footer,
}: {
  label: string;
  close: () => void;
  children: ReactNode;
  variant?: "dialog" | "drawer" | "palette";
  size?: "md" | "lg";
  subtitle?: string;
  actions?: ReactNode;
  footer?: ReactNode;
}) {
  const id = useId();
  const subtitleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const backdropDown = useRef(false);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = dialog.ownerDocument.activeElement;
    const initial = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'input:enabled, button:enabled:not([aria-label="关闭"]):not([tabindex="-1"])',
      ),
    ).find((element) => !element.closest("[hidden]"));
    initial?.setAttribute("autofocus", "");
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    initial?.focus();
    initial?.removeAttribute("autofocus");
    return () => {
      if (dialog.open && typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
      if (previous instanceof HTMLElement && previous.isConnected) {
        previous.focus();
      }
    };
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      {...(subtitle ? { "aria-describedby": subtitleId } : {})}
      className="lyo-dialog"
      data-variant={variant}
      data-size={size}
      onMouseDown={(event) => {
        backdropDown.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (backdropDown.current && event.target === event.currentTarget)
          close();
        backdropDown.current = false;
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        if (typeof event.currentTarget.showModal !== "function") {
          event.preventDefault();
          close();
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <div
        className={
          variant === "palette"
            ? "lyo-dialog__panel lyo-palette"
            : "lyo-dialog__panel"
        }
      >
        {variant === "palette" ? (
          <>
            <h2 id={id} className="lyo-sr-only">
              {label}
            </h2>
            {actions}
          </>
        ) : (
          <header className="lyo-dialog__header">
            <div className="lyo-dialog__titles">
              <h2 id={id}>{label}</h2>
              {subtitle && (
                <p id={subtitleId} className="lyo-dialog__subtitle">
                  {subtitle}
                </p>
              )}
            </div>
            {actions && <div className="lyo-dialog__actions">{actions}</div>}
            <button
              type="button"
              className="lyo-icon-btn"
              aria-label="关闭"
              onClick={close}
            >
              <Icon name="close" />
            </button>
          </header>
        )}
        <div className="lyo-dialog__body lyo-dialog-body lyo-scroll">
          {children}
        </div>
        {footer &&
          (variant === "palette" ? (
            <footer className="lyo-palette__footer" aria-hidden="true">
              {footer}
            </footer>
          ) : (
            <footer className="lyo-dialog__footer">{footer}</footer>
          ))}
      </div>
    </dialog>
  );
}

function SearchDialog({
  search,
  recent,
  select,
  close,
}: {
  search: (query: string) => Promise<SearchHit[]>;
  recent: PageEntry[];
  select: (id: string) => void;
  close: () => void;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [results, setResults] = useState<SearchHit[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const listId = useId();
  const term = query.trim();
  const rows = term
    ? results
    : recent.map((page) => ({ ...page, snippet: "" }));

  useEffect(() => {
    if (!term) return;
    let current = true;
    void search(term).then(
      (results) => {
        if (current) {
          setResults(results);
          setLoading(false);
        }
      },
      (problem: unknown) => {
        if (current) {
          setError(String(problem));
          setLoading(false);
        }
      },
    );
    return () => {
      current = false;
    };
  }, [search, term]);

  return (
    <Dialog
      label="搜索页面"
      variant="palette"
      close={close}
      actions={
        <div className="lyo-palette__input-row">
          <Icon name="search" />
          <input
            className="lyo-search-input"
            aria-label="搜索关键词"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={
              rows[selected] ? `${listId}-${selected}` : undefined
            }
            value={query}
            placeholder="输入标题或正文关键词"
            onChange={(event) => {
              setQuery(event.target.value);
              setResults([]);
              setError("");
              setLoading(Boolean(event.target.value.trim()));
              setSelected(0);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                if (!rows.length) return;
                const change = event.key === "ArrowDown" ? 1 : -1;
                const next = (selected + change + rows.length) % rows.length;
                setSelected(next);
                document
                  .getElementById(`${listId}-${next}`)
                  ?.scrollIntoView?.({ block: "nearest" });
              }
              if (event.key === "Enter") {
                const row = rows[selected];
                if (row) {
                  event.preventDefault();
                  select(row.doc_id);
                }
              }
            }}
          />
          {loading && (
            <span className="lyo-spinner" role="status" aria-label="加载中" />
          )}
          <button
            type="button"
            className="lyo-kbd-btn"
            aria-label="关闭"
            onClick={close}
          >
            esc
          </button>
        </div>
      }
      footer="↑↓ 选择 · ↵ 打开 · esc 关闭"
    >
      {!term && <h3 className="lyo-palette__caption">最近访问</h3>}
      <div
        role="listbox"
        id={listId}
        aria-label="搜索结果"
        className="lyo-results"
      >
        {rows.map((row, index) => (
          <div
            key={row.doc_id}
            id={`${listId}-${index}`}
            role="option"
            tabIndex={-1}
            aria-selected={index === selected}
            onMouseEnter={() => setSelected(index)}
          >
            <button
              type="button"
              tabIndex={-1}
              onClick={() => select(row.doc_id)}
            >
              <Icon name="doc" />
              <strong data-untitled={isUntitled(row)}>{pageTitle(row)}</strong>
              {row.snippet && (
                <span>
                  <Highlight snippet={row.snippet} />
                </span>
              )}
            </button>
          </div>
        ))}
      </div>
      {error ? (
        <p className="lyo-notice" role="alert">
          <Icon name="alert" />
          {error}
        </p>
      ) : (
        !rows.length && (
          <p className="lyo-muted">
            {loading
              ? "正在搜索…"
              : term
                ? "没有匹配的页面。"
                : "暂无最近访问。"}
          </p>
        )
      )}
    </Dialog>
  );
}
