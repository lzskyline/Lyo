import {
  type ComponentType,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  Backlink,
  BulkDeleteAlertView,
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
  SyncConfigView,
  SyncRunSummary,
  VaultStatus,
} from "../../host-bridge/src";
import { DocumentSave } from "./document-save";
import { Icon } from "./Icon";

type Width = "standard" | "wide";
type Theme = "system" | "light" | "dark";
type Panel = "search" | "trash" | "history" | "backup" | "transfer" | null;

type EditorHeading = { level: number; text: string; position: number };
type MentionPage = { pageId: string; label: string; heading?: string };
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

type EditorProps = {
  docId: string;
  initialSnapshot: Uint8Array;
  widthMode: Width;
  onLocalUpdate: (bytes: Uint8Array) => void;
  onQueryPages: (query: string, heading?: string) => Promise<MentionPage[]>;
  onOutlineChange: (outline: EditorHeading[]) => void;
  renderDiagram?: (request: DiagramRequest) => Promise<DiagramOutput>;
};

type OpenPage = { meta: DocumentMeta; bytes: Uint8Array; session: number };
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

function widePreference() {
  return (
    typeof matchMedia === "function" && matchMedia("(min-width: 900px)").matches
  );
}

export function LyoWorkspaceApp({ bridge, Editor, registerCloseGuard }: Props) {
  const [pages, setPages] = useState<PageEntry[]>([]);
  const [recent, setRecent] = useState<PageEntry[]>([]);
  const [trash, setTrash] = useState<PageEntry[]>([]);
  const [doc, setDoc] = useState<OpenPage | null>(null);
  const [title, setTitle] = useState("");
  const [cache, setCache] = useState<FirstPaintCache | null>(null);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [editorOutline, setEditorOutline] = useState<EditorHeading[] | null>(
    null,
  );
  const [links, setLinks] = useState<Backlink[]>([]);
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [syncConfig, setSyncConfig] = useState<SyncConfigView | null>(null);
  const [bulkAlerts, setBulkAlerts] = useState<BulkDeleteAlertView[]>([]);
  const [syncRun, setSyncRun] = useState<SyncRunSummary | null>(null);
  const [theme, setTheme] = useState<Theme>(savedTheme);
  const [width, setWidth] = useState<Width>(savedWidth);
  const [dark, setDark] = useState(
    () =>
      typeof matchMedia === "function" &&
      matchMedia("(prefers-color-scheme: dark)").matches,
  );
  const [left, setLeft] = useState(widePreference);
  const [right, setRight] = useState(widePreference);
  const [panel, setPanel] = useState<Panel>(null);
  const [error, setError] = useState("");
  const [opening, setOpening] = useState(true);
  const [pageMenu, setPageMenu] = useState<string | null>(null);
  const [iconDraft, setIconDraft] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [revisions, setRevisions] = useState<Revision[]>([]);
  const [selectedRevision, setSelectedRevision] = useState<string | null>(null);
  const [diff, setDiff] = useState<DiffBlock[]>([]);
  const [busy, setBusy] = useState(false);
  const [transferPath, setTransferPath] = useState("");
  const [importPath, setImportPath] = useState("");
  const [wolaiPath, setWolaiPath] = useState("");
  const [transferResult, setTransferResult] = useState<TransferResult | null>(
    null,
  );
  const [menuPosition, setMenuPosition] = useState({ top: 0, left: 0 });
  const [menuView, setMenuView] = useState<"menu" | "icon" | "move">("menu");
  const [scrolled, setScrolled] = useState(false);
  const [activeHeading, setActiveHeading] = useState(0);

  const session = useRef(0);
  const transition = useRef(0);
  const active = useRef<string | null>(null);
  const editorRoot = useRef<HTMLElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const leftToggleRef = useRef<HTMLButtonElement>(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const rightToggleRef = useRef<HTMLButtonElement>(null);
  const rightPanelRef = useRef<HTMLElement>(null);
  const saves = useRef<{ docId: string; queue: DocumentSave } | null>(null);
  const docId = doc?.meta.doc_id;
  const report = useCallback((problem: unknown) => {
    setError(problem instanceof Error ? problem.message : String(problem));
  }, []);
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
    const [tree, visited, recycle, vault, config, alerts] = await Promise.all([
      bridge.listPages(),
      bridge.listRecent(8),
      bridge.listTrash(),
      bridge.getVaultStatus(),
      bridge.getSyncConfig(),
      bridge.listBulkDeleteAlerts(),
    ]);
    setPages(tree);
    setRecent(visited);
    setTrash(recycle);
    setStatus(vault);
    setSyncConfig(config);
    setBulkAlerts(alerts);
  }, [bridge]);

  const refreshContext = useCallback(
    async (id: string) => {
      const [headings, backlinks] = await Promise.all([
        bridge.extractOutline(id),
        bridge.listBacklinks(id),
      ]);
      if (active.current === id) {
        setOutline(headings);
        setLinks(backlinks);
      }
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

  const openPage = useCallback(
    async (id: string) => {
      if (id === active.current) return;
      const request = ++transition.current;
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
          await bridge.applyDocumentUpdateBytes(id, bytes, batch, "local");
          safely(
            Promise.all([
              remember(id),
              refreshContext(id),
              bridge.getVaultStatus().then(setStatus),
            ]),
          );
        }, report);
        saves.current = { docId: id, queue };
        setDoc({ meta, bytes, session: ++session.current });
        setTitle(meta.title);
        setOutline([]);
        setEditorOutline(null);
        setLinks([]);
        setPageMenu(null);
        if (!widePreference()) setLeft(false);
        await bridge.recordPageOpened(id);
        await Promise.all([refresh(), refreshContext(id), remember(id)]);
      } finally {
        if (request === transition.current) setOpening(false);
      }
    },
    [bridge, refresh, refreshContext, remember, report, safely],
  );

  useEffect(() => {
    let current = true;
    safely(
      (async () => {
        try {
          const first = await bridge.loadFirstPaintCache().catch(() => null);
          if (!current) return;
          setCache(first);
          const tree = await bridge.listPages();
          if (!current) return;
          const initial =
            tree.find((page) => page.doc_id === first?.doc_id) ??
            (await bridge.listRecent(1))[0] ??
            tree[0];
          if (!current) return;
          if (initial) await openPage(initial.doc_id);
          else await refresh();
        } finally {
          if (current) setOpening(false);
        }
      })(),
    );
    return () => {
      current = false;
    };
  }, [bridge, openPage, refresh, safely]);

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
    if (typeof matchMedia !== "function") return;
    const viewport = matchMedia("(min-width: 900px)");
    const resize = (event: MediaQueryListEvent) => {
      setLeft(event.matches);
      setRight(event.matches);
    };
    viewport.addEventListener("change", resize);
    return () => viewport.removeEventListener("change", resize);
  }, []);

  useEffect(() => {
    localStorage.setItem("lyo-theme", theme);
  }, [theme]);
  useEffect(() => {
    localStorage.setItem("lyo-width", width);
  }, [width]);

  useEffect(() => {
    const documentElement = editorRoot.current;
    if (!documentElement) return;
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
    const headings = editorRoot.current?.querySelectorAll(
      ".ProseMirror :is(h1,h2,h3,h4)",
    );
    if (!headings?.length) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.find((entry) => entry.isIntersecting);
        if (visible) {
          const index = Array.from(headings).indexOf(visible.target as Element);
          if (index >= 0) setActiveHeading(index);
        }
      },
      { root: editorRoot.current, threshold: 0.1 },
    );
    headings.forEach((heading) => {
      observer.observe(heading);
    });
    return () => observer.disconnect();
  }, [doc?.session, editorOutline]);

  useEffect(() => {
    if (!pageMenu) return;
    const close = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        !layerRef.current?.contains(target) &&
        !menuButtonRef.current?.contains(target)
      ) {
        setPageMenu(null);
      }
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [pageMenu]);

  useEffect(() => {
    if (!pageMenu) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPageMenu(null);
        menuButtonRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [pageMenu]);

  useEffect(() => {
    if (!pageMenu) return;
    queueMicrotask(() =>
      layerRef.current?.querySelector<HTMLButtonElement>("button")?.focus(),
    );
  }, [pageMenu, menuView]);

  useEffect(() => {
    if (!left || widePreference()) return;
    queueMicrotask(() => searchTriggerRef.current?.focus());
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setLeft(false);
        setRight(false);
        leftToggleRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [left]);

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
      if (event.key === "Escape") {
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
    if (panel !== "transfer" || transferPath) return;
    let current = true;
    safely(
      bridge.defaultExportDir().then((directory) => {
        if (current) setTransferPath(directory);
      }),
    );
    return () => {
      current = false;
    };
  }, [bridge, panel, safely, transferPath]);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPanel((value) => (value === "search" ? null : "search"));
      }
    };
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
    document.addEventListener("keydown", shortcut);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", flush);
    window.addEventListener("beforeunload", onUnload);
    return () => {
      document.removeEventListener("keydown", shortcut);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", flush);
      window.removeEventListener("beforeunload", onUnload);
      if (close) void close.then((unbind) => unbind()).catch(() => {});
    };
  }, [registerCloseGuard, safely]);

  const saveBody = useCallback(
    (bytes: Uint8Array) => {
      if (saves.current?.docId === docId) saves.current?.queue.enqueue(bytes);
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
        label: title || "未命名页面",
      }));
      if (heading === undefined) return pages;
      const matches = await Promise.all(
        pages.map(async (page) =>
          (await bridge.extractOutline(page.pageId))
            .filter((item) =>
              item.title
                .toLocaleLowerCase()
                .includes(heading.toLocaleLowerCase()),
            )
            .map((item) => ({ ...page, heading: item.title })),
        ),
      );
      return matches.flat();
    },
    [bridge, queryPages],
  );

  async function createPage(parentId: string | null) {
    const id = await bridge.createPage(parentId, "未命名页面");
    if (parentId)
      setCollapsed((items) => {
        const next = new Set(items);
        next.delete(parentId);
        return next;
      });
    await openPage(id);
    document.getElementById("lyo-title")?.focus();
  }

  async function saveTitle() {
    if (!docId || doc.meta.read_only) return;
    const value = title.trim() || "未命名页面";
    const previous = pages.find((page) => page.doc_id === docId)?.title;
    if (previous !== value) {
      await bridge.renamePage(docId, value);
      await refresh();
    }
    if (active.current === docId)
      setTitle((current) => (current === title ? value : current));
  }

  async function removePage(id: string) {
    if (active.current === id) await saves.current?.queue.flush();
    await bridge.softDeletePage(id);
    setPageMenu(null);
    if (active.current === id) {
      active.current = null;
      saves.current = null;
      setDoc(null);
      setCache(null);
      setOutline([]);
      setEditorOutline(null);
      setLinks([]);
    }
    await refresh();
  }

  async function showHistory() {
    if (!docId) return;
    await saves.current?.queue.flush();
    setSelectedRevision(null);
    setDiff([]);
    setRevisions(await bridge.listRevisions(docId));
    setPanel("history");
  }

  async function exportMarkdown(includeChildren: boolean) {
    if (!docId || !transferPath.trim()) return;
    await saves.current?.queue.flush();
    const summary = await bridge.exportMarkdown(
      docId,
      transferPath.trim(),
      includeChildren,
    );
    setTransferResult({ kind: "markdown", summary });
  }

  async function exportPdf() {
    if (!docId || !transferPath.trim()) return;
    await saves.current?.queue.flush();
    const pdfTheme = theme === "system" ? (dark ? "dark" : "light") : theme;
    const summary = await bridge.exportPdf(
      docId,
      pdfOutputPath(transferPath, doc?.meta.title ?? ""),
      pdfTheme,
    );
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

  const byId = new Map(pages.map((page) => [page.doc_id, page]));
  const crumbs: PageEntry[] = [];
  let ancestor = docId ? byId.get(docId) : undefined;
  const seenCrumbs = new Set<string>();
  while (ancestor && !seenCrumbs.has(ancestor.doc_id)) {
    crumbs.unshift(ancestor);
    seenCrumbs.add(ancestor.doc_id);
    ancestor = ancestor.parent_id ? byId.get(ancestor.parent_id) : undefined;
  }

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
        <span>{page.title}</span>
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
            data-active={page.doc_id === docId ? "true" : undefined}
            data-menu-open={pageMenu === id ? "true" : undefined}
            style={{ "--lyo-shell-depth": depth } as CSSProperties}
          >
            {children > 0 ? (
              <button
                type="button"
                className="lyo-icon-btn lyo-tree-disclosure"
                aria-expanded={!folded}
                aria-label={`展开或折叠 ${page.title}`}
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
              <span className="lyo-disclosure-spacer" />
            )}
            {navRow(page)}
            <button
              type="button"
              className="lyo-icon-btn lyo-tree-add"
              data-size="sm"
              aria-label={`在 ${page.title} 下新建子页面`}
              onClick={() => safely(createPage(id))}
            >
              <Icon name="plus" />
            </button>
            <button
              type="button"
              ref={pageMenu === id ? menuButtonRef : undefined}
              className="lyo-icon-btn lyo-tree-menu"
              data-size="sm"
              aria-label={`${page.title} 的页面操作`}
              aria-haspopup="menu"
              aria-expanded={pageMenu === id}
              onClick={(event) => {
                if (pageMenu === id) {
                  setPageMenu(null);
                  return;
                }
                const anchor = event.currentTarget.getBoundingClientRect();
                setMenuPosition({
                  top: Math.min(window.innerHeight - 320, anchor.bottom + 4),
                  left: Math.min(
                    window.innerWidth - 248,
                    Math.max(8, anchor.left),
                  ),
                });
                setMenuView("menu");
                setPageMenu(id);
                setIconDraft(page.icon ?? "");
              }}
            >
              <Icon name="more" />
            </button>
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

  const visibleOutline =
    editorOutline?.map(({ level, text, position }) => ({
      level,
      title: text,
      anchor_id: String(position),
    })) ?? outline;
  const outlineMinLevel = visibleOutline.reduce(
    (minimum, item) => Math.min(minimum, item.level),
    visibleOutline[0]?.level ?? 1,
  );
  const syncLabel = status?.pending_outbox
    ? `${status.pending_outbox} 条待同步`
    : status?.sync_state === "synced"
      ? "已同步"
      : "离线";
  const preview =
    cache && (docId === cache.doc_id || (!doc && opening)) ? (
      <StaticPage cache={cache} />
    ) : null;
  const menuPage = pageMenu ? byId.get(pageMenu) : undefined;

  return (
    <main
      className="lyo-workspace"
      data-theme={
        theme === "dark" || (theme === "system" && dark) ? "dark" : "light"
      }
      data-left={left ? "open" : "closed"}
      data-right={right ? "open" : "closed"}
    >
      <header className="lyo-top" data-scrolled={scrolled ? "true" : undefined}>
        <div className="lyo-brand">
          <button
            ref={leftToggleRef}
            className="lyo-icon-btn"
            type="button"
            aria-label="切换页面导航"
            aria-expanded={left}
            aria-controls="lyo-left"
            onClick={() => {
              setLeft(!left);
              if (!widePreference()) setRight(false);
            }}
          >
            <Icon name="sidebar-left" />
          </button>
        </div>
        <nav className="lyo-breadcrumbs" aria-label="面包屑">
          <button
            type="button"
            onClick={() => setDoc(doc)}
            className="lyo-crumb-root"
          >
            知识库
          </button>
          {crumbs.map((page) => (
            <span key={page.doc_id}>
              <Icon name="chevron-right" size={12} />
              <button
                type="button"
                onClick={() => safely(openPage(page.doc_id))}
              >
                {page.title}
              </button>
            </span>
          ))}
        </nav>
        <div className="lyo-tools">
          <button
            className="lyo-icon-btn"
            type="button"
            aria-label="历史版本"
            data-tooltip="历史版本"
            disabled={!doc}
            onClick={() => safely(showHistory())}
          >
            <Icon name="history" />
            <span className="lyo-sr-only">历史版本</span>
          </button>
          <button
            ref={rightToggleRef}
            className="lyo-icon-btn"
            type="button"
            aria-label="导入/导出"
            data-tooltip="导入/导出"
            onClick={() => setPanel("transfer")}
          >
            <Icon name="transfer" />
            <span className="lyo-sr-only">导入/导出</span>
          </button>
          <div className="lyo-segmented" role="radiogroup" aria-label="主题">
            {(["system", "light", "dark"] as const).map((value) => (
              // biome-ignore lint/a11y/useSemanticElements: the segmented control uses roving button focus by contract
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={theme === value}
                tabIndex={theme === value ? 0 : -1}
                aria-label={
                  value === "system"
                    ? "跟随系统"
                    : value === "light"
                      ? "浅色"
                      : "深色"
                }
                onClick={() => setTheme(value)}
                onKeyDown={(event) => {
                  const values: Theme[] = ["system", "light", "dark"];
                  const index = values.indexOf(value);
                  const next =
                    event.key === "ArrowRight"
                      ? (index + 1) % values.length
                      : event.key === "ArrowLeft"
                        ? (index + values.length - 1) % values.length
                        : event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? values.length - 1
                            : -1;
                  if (next >= 0) {
                    event.preventDefault();
                    const nextTheme = values[next] ?? value;
                    setTheme(nextTheme);
                    (
                      event.currentTarget.parentElement?.children[next] as
                        | HTMLElement
                        | undefined
                    )?.focus();
                  }
                }}
              >
                <Icon
                  name={
                    value === "system"
                      ? "monitor"
                      : value === "light"
                        ? "sun"
                        : "moon"
                  }
                />
              </button>
            ))}
          </div>
          <button
            className="lyo-icon-btn"
            type="button"
            aria-pressed={width === "wide"}
            aria-label={width === "wide" ? "标准宽度" : "全宽"}
            data-tooltip={width === "wide" ? "标准宽度" : "全宽"}
            onClick={() => setWidth(width === "wide" ? "standard" : "wide")}
          >
            <Icon name="width" />
            <span className="lyo-sr-only">
              {width === "wide" ? "标准宽度" : "全宽"}
            </span>
          </button>
          <span className="lyo-divider-v" aria-hidden="true" />
          <button
            className="lyo-icon-btn"
            type="button"
            aria-label="切换大纲与反链"
            aria-expanded={right}
            aria-controls="lyo-right"
            onClick={() => {
              setRight(!right);
              if (!widePreference()) setLeft(false);
            }}
          >
            <Icon name="sidebar-right" />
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
          <div className="lyo-left__head">Lyo</div>
          <button
            ref={searchTriggerRef}
            className="lyo-search-trigger"
            type="button"
            onClick={() => setPanel("search")}
          >
            <Icon name="search" /> 搜索页面 <kbd className="lyo-kbd">⌘ K</kbd>
          </button>
          <div className="lyo-left__scroll lyo-scroll">
            {pages.some((page) => page.pinned) && (
              <section>
                <h2>置顶收藏</h2>
                {pages
                  .filter((page) => page.pinned)
                  .map((page) => (
                    <div
                      className="lyo-tree-row"
                      data-active={page.doc_id === docId ? "true" : undefined}
                      key={page.doc_id}
                    >
                      <span className="lyo-disclosure-spacer" />
                      {navRow(page)}
                    </div>
                  ))}
              </section>
            )}
            {recent.length > 0 && (
              <section>
                <h2>最近访问</h2>
                {recent.map((page) => (
                  <div
                    className="lyo-tree-row"
                    data-active={page.doc_id === docId ? "true" : undefined}
                    key={page.doc_id}
                  >
                    <span className="lyo-disclosure-spacer" />
                    {navRow(page)}
                  </div>
                ))}
              </section>
            )}
            <section>
              <div className="lyo-section-heading">
                <h2>全部页面</h2>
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
              onClick={() => setPanel("trash")}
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
        <article ref={editorRoot} className="lyo-document lyo-scroll">
          <div className="lyo-document-body" data-width={width}>
            {error && (
              <div className="lyo-notice" role="alert">
                {error}{" "}
                <button type="button" onClick={() => setError("")}>
                  关闭提示
                </button>
              </div>
            )}
            {bulkAlerts
              .filter((alert) => !alert.dismissed)
              .map((alert) => (
                <div className="lyo-notice" role="status" key={alert.alert_id}>
                  检测到大批量删除，影响 {alert.deleted_pages} 个页面、
                  {alert.chars_removed} 个字。
                  <button
                    type="button"
                    onClick={() =>
                      safely(
                        bridge
                          .undoBulkDeleteAlert(alert.alert_id)
                          .then(refresh),
                      )
                    }
                  >
                    一键撤销恢复
                  </button>
                  <button
                    type="button"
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
            {doc ? (
              <>
                <input
                  id="lyo-title"
                  aria-label="页面标题"
                  className="lyo-title"
                  value={title}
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
                  <Suspense fallback={preview ?? <p>正在加载正文…</p>}>
                    <Editor
                      key={doc.session}
                      docId={doc.meta.doc_id}
                      initialSnapshot={doc.bytes}
                      widthMode={width}
                      onLocalUpdate={saveBody}
                      onQueryPages={queryMentionPages}
                      onOutlineChange={setEditorOutline}
                      renderDiagram={diagramRenderer}
                    />
                  </Suspense>
                )}
              </>
            ) : (
              (preview ??
              (opening ? (
                <p>正在打开知识库…</p>
              ) : (
                <div className="lyo-empty">
                  <h1>你的知识库</h1>
                  <button
                    type="button"
                    className="lyo-primary"
                    onClick={() => safely(createPage(null))}
                  >
                    新建页面
                  </button>
                </div>
              )))
            )}
          </div>
        </article>
        <aside
          id="lyo-right"
          ref={rightPanelRef}
          className="lyo-right lyo-scroll"
          aria-label="大纲与反向链接"
          hidden={!right}
        >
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
                  <strong>{link.source_title}</strong>
                  <span>{link.snippet}</span>
                </button>
              ))
            ) : (
              <p className="lyo-muted">暂无页面链接到这里。</p>
            )}
          </section>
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
          data-state={
            status?.sync_state === "error"
              ? "error"
              : status?.pending_outbox
                ? "pending"
                : status?.sync_state === "synced"
                  ? "synced"
                  : "offline"
          }
          onClick={() => setPanel("backup")}
        >
          <span className="lyo-status-dot" />
          {syncLabel}
        </button>
        <span className="lyo-health">
          <span data-healthy={status?.vps_healthy ? "true" : "false"} />
          <span className="lyo-sr-only">
            VPS {status?.vps_healthy ? "正常" : "不可用"}
          </span>
          VPS <span data-healthy={status?.koofr_healthy ? "true" : "false"} />
          <span className="lyo-sr-only">
            Koofr {status?.koofr_healthy ? "正常" : "不可用"}
          </span>
          Koofr
        </span>
        <span className="lyo-status__times">
          <span>同步 {clock(status?.last_sync_at)}</span>
          <span>快照 {clock(status?.last_snapshot_at)}</span>
          <span>备份 {clock(status?.last_backup_at)}</span>
        </span>
      </footer>
      {panel === "search" && (
        <SearchDialog
          search={queryPages}
          recent={recent}
          close={() => setPanel(null)}
          select={(id) => {
            setPanel(null);
            safely(openPage(id));
          }}
        />
      )}
      {panel === "trash" && (
        <Dialog label="回收站" drawer close={() => setPanel(null)}>
          {trash.length ? (
            trash.map((page) => (
              <div className="lyo-record" key={page.doc_id}>
                <div>
                  <strong>{page.title}</strong>
                  {page.edited_after_delete && (
                    <span className="lyo-badge">删除后有修改</span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    safely(bridge.restorePage(page.doc_id).then(refresh))
                  }
                >
                  恢复
                </button>
              </div>
            ))
          ) : (
            <p className="lyo-muted">回收站为空。</p>
          )}
        </Dialog>
      )}
      {panel === "transfer" && (
        <Dialog label="导入与导出" close={() => setPanel(null)}>
          <section className="lyo-transfer-section">
            <h3>导出</h3>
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
            <div className="lyo-transfer-actions">
              <button
                type="button"
                disabled={!doc}
                onClick={() => safely(exportMarkdown(false))}
              >
                当前页 Markdown
              </button>
              <button
                type="button"
                disabled={!doc}
                onClick={() => safely(exportMarkdown(true))}
              >
                页面树 Markdown
              </button>
              <button
                type="button"
                disabled={!doc}
                onClick={() => safely(exportPdf())}
              >
                当前页 PDF
              </button>
            </div>
            {!doc && <p className="lyo-muted">打开页面后可导出当前内容。</p>}
          </section>
          <section className="lyo-transfer-section">
            <h3>导入</h3>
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
              className="lyo-primary"
              disabled={busy || !importPath.trim()}
              onClick={() => safely(importMarkdown())}
            >
              导入 Markdown
            </button>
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
              className="lyo-primary"
              disabled={busy || !wolaiPath.trim()}
              onClick={() => confirm(importWolai)}
            >
              导入 wolai
            </button>
          </section>
          {transferResult && <TransferSummary result={transferResult} />}
        </Dialog>
      )}
      {panel === "history" && docId && (
        <Dialog label="历史版本" drawer close={() => setPanel(null)}>
          <button
            type="button"
            disabled={doc.meta.read_only || busy}
            onClick={() =>
              confirm(async () => {
                await saves.current?.queue.flush();
                await bridge.createRevision(docId, "manual");
                setRevisions(await bridge.listRevisions(docId));
              })
            }
          >
            创建版本
          </button>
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
                        : rev.reason}
                  </span>
                </button>
              </li>
            ))}
          </ol>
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
              <button
                type="button"
                disabled={doc.meta.read_only || busy}
                className="lyo-primary"
                onClick={() => confirm(restoreRevision)}
              >
                恢复此版本
              </button>
            </>
          )}
          {error && (
            <p role="alert" className="lyo-notice">
              {error}
            </p>
          )}
        </Dialog>
      )}
      {panel === "backup" && (
        <Dialog label="同步与备份" close={() => setPanel(null)}>
          <form
            className="lyo-backup-form"
            onSubmit={(event) => {
              event.preventDefault();
              const fields = new FormData(event.currentTarget);
              confirm(async () => {
                const config = await bridge.pairVps(
                  String(fields.get("vpsUrl") ?? ""),
                  String(fields.get("pairingCode") ?? ""),
                  String(fields.get("deviceName") ?? ""),
                );
                setSyncConfig(config);
              });
            }}
          >
            <label>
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
              <input name="deviceName" defaultValue="Mac" />
            </label>
            <button className="lyo-primary" type="submit" disabled={busy}>
              配对 VPS
            </button>
          </form>
          <form
            className="lyo-backup-form"
            onSubmit={(event) => {
              event.preventDefault();
              const fields = new FormData(event.currentTarget);
              confirm(async () => {
                const config = await bridge.saveKoofrSyncConfig(
                  String(fields.get("koofrUsername") ?? ""),
                  String(fields.get("koofrPassword") ?? ""),
                  String(fields.get("koofrWorkspace") ?? ""),
                  String(fields.get("koofrWebdav") ?? "") || null,
                );
                setSyncConfig(config);
              });
            }}
          >
            <label>
              Koofr 用户名
              <input
                name="koofrUsername"
                type="email"
                autoComplete="username"
                defaultValue={syncConfig?.koofr_username ?? ""}
              />
            </label>
            <label>
              Koofr 应用密码
              <input name="koofrPassword" type="password" autoComplete="off" />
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
              <input name="koofrWebdav" placeholder="可选" />
            </label>
            <button type="submit" disabled={busy}>
              保存 Koofr 配置
            </button>
          </form>
          <button
            className="lyo-primary"
            type="button"
            disabled={busy}
            onClick={() =>
              confirm(async () => {
                const result = await bridge.triggerSync();
                setSyncRun(result);
                await refresh();
              })
            }
          >
            立即双向同步
          </button>
          {syncRun && (
            <p className="lyo-notice" role="status">
              {syncRun.detail}，VPS {syncRun.vps_healthy ? "正常" : "不可用"}
              ，Koofr {syncRun.koofr_healthy ? "正常" : "不可用"}，已推送{" "}
              {syncRun.pushed}，已拉取 {syncRun.pulled}
              {syncRun.read_only ? "，当前只读" : ""}
            </p>
          )}
          <dl className="lyo-status-details">
            <dt>同步</dt>
            <dd>{syncLabel}</dd>
            <dt>最后同步</dt>
            <dd>{clock(status?.last_sync_at)}</dd>
            <dt>本地快照</dt>
            <dd>{clock(status?.last_snapshot_at)}</dd>
            <dt>Koofr 备份</dt>
            <dd>{clock(status?.last_backup_at)}</dd>
            <dt>VPS</dt>
            <dd>{status?.vps_healthy ? "正常" : "未连接"}</dd>
            <dt>设备</dt>
            <dd>{status?.device_id}</dd>
          </dl>
          <button
            disabled={busy}
            type="button"
            onClick={() =>
              confirm(async () => {
                await saves.current?.queue.flush();
                await bridge.createLocalSnapshot();
                await refresh();
              })
            }
          >
            立即本地快照
          </button>
          <form
            className="lyo-backup-form"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              const fields = new FormData(event.currentTarget);
              const form = event.currentTarget;
              confirm(async () => {
                await bridge.uploadSnapshotToKoofr({
                  username: String(fields.get("username") ?? ""),
                  password: String(fields.get("password") ?? ""),
                });
                form.reset();
                await refresh();
              });
            }}
          >
            <label>
              Koofr 用户名
              <input
                name="username"
                type="email"
                autoComplete="username"
                required
              />
            </label>
            <label>
              Koofr 应用密码
              <input
                name="password"
                type="password"
                autoComplete="off"
                required
              />
            </label>
            <button
              className="lyo-primary"
              type="submit"
              disabled={busy || status?.last_snapshot_at == null}
            >
              上传快照到 Koofr
            </button>
          </form>
          {error && (
            <p role="alert" className="lyo-notice">
              {error}
            </p>
          )}
        </Dialog>
      )}
      <div className="lyo-layer" ref={layerRef}>
        {menuPage && (
          // biome-ignore lint/a11y/useAriaPropsSupportedByRole: menu and dialog labels are required for screen readers
          // biome-ignore lint/a11y/noStaticElementInteractions: the popover owns keyboard navigation
          <div
            className="lyo-popover lyo-page-actions"
            role={menuView === "menu" ? "menu" : "dialog"}
            aria-label={
              menuView === "menu"
                ? "页面操作"
                : menuView === "icon"
                  ? "更换图标"
                  : "移动页面"
            }
            tabIndex={-1}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setPageMenu(null);
                menuButtonRef.current?.focus();
                return;
              }
              if (
                menuView !== "menu" ||
                !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)
              )
                return;
              const items = [
                ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
                  "button",
                ),
              ];
              const current = items.indexOf(event.target as HTMLButtonElement);
              const next =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? items.length - 1
                    : (current +
                        (event.key === "ArrowDown" ? 1 : items.length - 1)) %
                      items.length;
              event.preventDefault();
              items[next]?.focus();
            }}
            style={{ top: menuPosition.top, left: menuPosition.left }}
          >
            {menuView === "menu" && (
              <>
                <button
                  className="lyo-menu-item"
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setPageMenu(null);
                    safely(createPage(menuPage.doc_id));
                  }}
                >
                  <Icon name="page-plus" />
                  新建子页面
                </button>
                <button
                  className="lyo-menu-item"
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setPageMenu(null);
                    safely(
                      openPage(menuPage.doc_id).then(() =>
                        document.getElementById("lyo-title")?.focus(),
                      ),
                    );
                  }}
                >
                  <Icon name="edit" />
                  重命名
                </button>
                <button
                  className="lyo-menu-item"
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setPageMenu(null);
                    safely(bridge.togglePin(menuPage.doc_id).then(refresh));
                  }}
                >
                  <Icon name={menuPage.pinned ? "pin-off" : "pin"} />
                  {menuPage.pinned ? "取消置顶" : "置顶收藏"}
                </button>
                <button
                  className="lyo-menu-item"
                  type="button"
                  role="menuitem"
                  onClick={() => setMenuView("icon")}
                >
                  <Icon name="smile" />
                  更换图标…
                </button>
                <button
                  className="lyo-menu-item"
                  type="button"
                  role="menuitem"
                  onClick={() => setMenuView("move")}
                >
                  <Icon name="move" />
                  移动到…
                </button>
                {/* biome-ignore lint/a11y/useSemanticElements: menu separators are queried through the explicit ARIA role */}
                <div className="lyo-menu-separator" role="separator" />
                <button
                  className="lyo-menu-item"
                  data-tone="danger"
                  type="button"
                  role="menuitem"
                  onClick={() => safely(removePage(menuPage.doc_id))}
                >
                  <Icon name="trash" />
                  移入回收站
                </button>
              </>
            )}
            {menuView === "icon" && (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  safely(
                    bridge
                      .setPageIcon(menuPage.doc_id, iconDraft.trim() || null)
                      .then(refresh),
                  );
                  setPageMenu(null);
                }}
              >
                <button
                  className="lyo-menu-item"
                  type="button"
                  onClick={() => setMenuView("menu")}
                >
                  <Icon name="chevron-left" />
                  返回
                </button>
                <input
                  className="lyo-input"
                  aria-label="页面图标"
                  value={iconDraft}
                  maxLength={12}
                  onChange={(event) => setIconDraft(event.target.value)}
                />
                <button className="lyo-btn lyo-btn-primary" type="submit">
                  保存图标
                </button>
              </form>
            )}
            {menuView === "move" && (
              <>
                <button
                  className="lyo-menu-item"
                  type="button"
                  onClick={() => setMenuView("menu")}
                >
                  <Icon name="chevron-left" />
                  返回
                </button>
                <select
                  className="lyo-select"
                  aria-label="移动到"
                  value={menuPage.parent_id ?? ""}
                  onChange={(event) => {
                    const parentId = event.target.value || null;
                    const siblingCount = pages.filter(
                      (item) =>
                        item.parent_id === parentId &&
                        item.doc_id !== menuPage.doc_id,
                    ).length;
                    safely(
                      bridge
                        .movePage(menuPage.doc_id, parentId, siblingCount)
                        .then(refresh),
                    );
                    setPageMenu(null);
                  }}
                >
                  <option value="">知识库根目录</option>
                  {pages
                    .filter((item) => item.doc_id !== menuPage.doc_id)
                    .map((item) => (
                      <option value={item.doc_id} key={item.doc_id}>
                        {item.title}
                      </option>
                    ))}
                </select>
              </>
            )}
          </div>
        )}
      </div>
    </main>
  );
}

function TransferSummary({ result }: { result: TransferResult }) {
  return (
    <section className="lyo-transfer-result" aria-live="polite">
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

function Dialog({
  label,
  close,
  children,
  drawer = false,
}: {
  label: string;
  close: () => void;
  children: ReactNode;
  drawer?: boolean;
}) {
  const id = useId();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog?.showModal) dialog.showModal();
    else dialog?.setAttribute("open", "");
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      className={drawer ? "lyo-dialog lyo-drawer" : "lyo-dialog"}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <header>
        <h2 id={id}>{label}</h2>
        <button
          type="button"
          className="lyo-icon-btn"
          aria-label="关闭"
          onClick={close}
        >
          <Icon name="close" />
        </button>
      </header>
      <div className="lyo-dialog-body">{children}</div>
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
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const term = query.trim();
  const rows = term
    ? results
    : recent.map((page) => ({ ...page, snippet: "" }));

  useEffect(() => {
    input.current?.focus();
  }, []);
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
    <Dialog label="搜索页面" close={close}>
      <input
        className="lyo-search-input"
        ref={input}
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
      {!term && <h3>最近访问</h3>}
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
          >
            <button
              type="button"
              tabIndex={-1}
              onClick={() => select(row.doc_id)}
            >
              <strong>{row.title}</strong>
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
        <p role="alert">{error}</p>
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
