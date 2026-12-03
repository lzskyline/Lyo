// biome-ignore-all lint/a11y/useSemanticElements: Toolbar color swatches are intentionally button controls with radio semantics.
// biome-ignore-all lint/a11y/useAriaPropsForRole: Swatches provide aria-checked at runtime.
import {
  type LoroDocType,
  loroSyncPluginKey,
  updateLoroToPmState,
} from "loro-prosemirror";
import type { Node as ProseMirrorNode } from "prosemirror-model";
import { EditorState, NodeSelection, TextSelection } from "prosemirror-state";
import { CellSelection, isInTable } from "prosemirror-tables";
import { EditorView, type NodeView } from "prosemirror-view";
import type { ReactNode, PointerEvent as ReactPointerEvent } from "react";
import { useEffect, useRef, useState } from "react";
import {
  convertBlockTransaction,
  copyBlockLink,
  deleteBlockTransaction,
  duplicateBlockTransaction,
  moveBlockTransaction,
  setBlockSemanticColorTransaction,
} from "./blockActions";
import { blockHandlePosition } from "./blockHandle";
import { normalizeClipboardPayload } from "./clipboardNormalizer";
import { semanticColorLabels, semanticColors } from "./colors";
import { placeAbove, safeCoords } from "./floating";
import { Icon } from "./Icon";
import {
  createLoroPlugins,
  createLoroSession,
  ImeRemoteUpdateQueue,
} from "./index";
import { createMarkdownInputRulesPlugin } from "./inputRules";
import { createEditorKeymap } from "./keymap";
import { insertPageMention, type PageResult } from "./mentions";
import {
  createEditorSchema,
  createEmptyDocument,
  parseDocumentJson,
} from "./schema";
import {
  createSlashMenuPlugin,
  editorMenuTrigger,
  executeSlashCommand,
  type MenuTrigger,
  slashMenuGroupLabels,
  visibleSlashMenu,
} from "./slashMenu";
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  deleteColumn,
  deleteRow,
  mergeSelectedCells,
  setCellBackground,
  splitSelectedCell,
  toggleHeaderColumn,
  toggleHeaderRow,
} from "./tables";
import "./editor.css";

export type EditorWidthMode = "standard" | "wide";
export type PageQuery = (
  query: string,
  heading?: string,
) => Promise<PageResult[]> | PageResult[];
export type DiagramRenderRequest = {
  engine: "mermaid" | "plantuml";
  source: string;
  theme?: "default" | "dark";
  fontStack?: string;
};
export type DiagramRenderOutput = {
  svg: string;
  fromCache?: boolean;
  error?: string;
  errorLine?: number;
};
export type EditorHeading = { level: number; text: string; position: number };
export type LyoEditorProps = {
  docId: string;
  initialSnapshot?: unknown;
  remoteUpdate?: Uint8Array;
  readOnly?: boolean;
  widthMode?: EditorWidthMode;
  onLocalUpdate?: (update: Uint8Array) => void;
  onQueryPages?: PageQuery;
  onOutlineChange?: (outline: EditorHeading[]) => void;
  renderDiagramSlot?: (node: ProseMirrorNode) => ReactNode;
  renderDiagram?: (
    request: DiagramRenderRequest,
  ) => Promise<DiagramRenderOutput>;
};

function initialDocument(
  snapshot: unknown,
  schema: ReturnType<typeof createEditorSchema>,
): ProseMirrorNode {
  if (
    snapshot &&
    typeof snapshot === "object" &&
    !(snapshot instanceof Uint8Array)
  ) {
    try {
      return parseDocumentJson(snapshot, schema);
    } catch {
      return createEmptyDocument(schema);
    }
  }
  return createEmptyDocument(schema);
}

function outlineOf(doc: ProseMirrorNode): EditorHeading[] {
  const outline: EditorHeading[] = [];
  doc.descendants((node, position) => {
    const level = Number(node.attrs.level);
    if (
      node.type.name === "heading" &&
      level >= 1 &&
      level <= 4 &&
      node.textContent
    )
      outline.push({ level, text: node.textContent, position });
  });
  return outline;
}

function taskItemView(
  node: ProseMirrorNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  const dom = document.createElement("li");
  dom.dataset.type = "task-item";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.disabled = !view.editable;
  checkbox.contentEditable = "false";
  checkbox.setAttribute("aria-label", "切换待办状态");
  const contentDOM = document.createElement("div");
  dom.append(checkbox, contentDOM);

  const updateChecked = (item: ProseMirrorNode) => {
    checkbox.checked = Boolean(item.attrs.checked);
    dom.dataset.checked = String(checkbox.checked);
  };
  const change = () => {
    const position = getPos();
    if (!view.editable || position === undefined) return;
    const current = view.state.doc.nodeAt(position);
    if (current?.type === node.type)
      view.dispatch(
        view.state.tr.setNodeMarkup(position, undefined, {
          ...current.attrs,
          checked: checkbox.checked,
        }),
      );
  };
  updateChecked(node);
  checkbox.addEventListener("change", change);
  return {
    dom,
    contentDOM,
    update(item) {
      if (item.type !== node.type) return false;
      updateChecked(item);
      return true;
    },
    stopEvent: (event) => event.target === checkbox,
    destroy: () => checkbox.removeEventListener("change", change),
  };
}

function toggleMark(
  view: EditorView,
  mark: string,
  attrs?: Record<string, unknown>,
): void {
  const { from, to } = view.state.selection;
  if (from === to) return;
  const markType = view.state.schema.marks[mark];
  if (!markType) return;
  if (
    (mark === "text_color" || mark === "bg_color") &&
    typeof attrs?.color === "string"
  ) {
    const color = attrs.color;
    const transaction = view.state.tr;
    if (color === "default" || semanticMarkActive(view, mark, color))
      transaction.removeMark(from, to, markType);
    else
      transaction
        .removeMark(from, to, markType)
        .addMark(from, to, markType.create({ color }));
    view.dispatch(transaction);
    return;
  }
  const active = view.state.doc.rangeHasMark(from, to, markType);
  view.dispatch(
    active
      ? view.state.tr.removeMark(from, to, markType)
      : view.state.tr.addMark(from, to, markType.create(attrs)),
  );
}

function markActive(view: EditorView, mark: string): boolean {
  const { from, to } = view.state.selection;
  if (from === to) return false;
  const type = view.state.schema.marks[mark];
  if (!type) return false;
  let sawText = false;
  let active = true;
  view.state.doc.nodesBetween(from, to, (node, position) => {
    if (!node.isText) return;
    const end = position + node.nodeSize;
    if (end <= from || position >= to) return;
    sawText = true;
    if (!node.marks.some((candidate) => candidate.type === type))
      active = false;
  });
  return sawText && active;
}

function semanticMarkActive(
  view: EditorView,
  mark: string,
  color: string,
): boolean {
  const { from, to } = view.state.selection;
  const type = view.state.schema.marks[mark];
  if (from === to || !type) return false;
  let sawText = false;
  let active = true;
  view.state.doc.nodesBetween(from, to, (node, position) => {
    if (!node.isText || position + node.nodeSize <= from || position >= to)
      return;
    sawText = true;
    const current = node.marks.find((candidate) => candidate.type === type);
    if (
      color === "default"
        ? current !== undefined && current.attrs.color !== "default"
        : current?.attrs.color !== color
    )
      active = false;
  });
  return sawText && active;
}

function tableHeaderActive(
  view: EditorView | null,
  axis: "row" | "column",
): boolean {
  if (!view) return false;
  const selection = view.state.selection;
  const $cell =
    selection instanceof CellSelection
      ? selection.$anchorCell
      : selection.$from;
  let cellDepth = -1;
  for (let depth = $cell.depth; depth >= 0; depth -= 1) {
    const role = $cell.node(depth).type.spec.tableRole;
    if (role === "cell" || role === "header_cell") {
      cellDepth = depth;
      break;
    }
  }
  if (cellDepth < 2) return false;
  const row = $cell.node(cellDepth - 1);
  const table = $cell.node(cellDepth - 2);
  if (axis === "row")
    return row.firstChild?.type.spec.tableRole === "header_cell";
  const index = $cell.index(cellDepth);
  for (let rowIndex = 0; rowIndex < table.childCount; rowIndex += 1) {
    if (
      table.child(rowIndex).child(index)?.type.spec.tableRole === "header_cell"
    )
      return true;
  }
  return false;
}

function tableBackgroundActive(
  view: EditorView | null,
  color: string,
): boolean {
  if (!view) return false;
  const selection = view.state.selection;
  const $cell =
    selection instanceof CellSelection
      ? selection.$anchorCell
      : selection.$from;
  for (let depth = $cell.depth; depth >= 0; depth -= 1) {
    const node = $cell.node(depth);
    const role = node.type.spec.tableRole;
    if (role === "cell" || role === "header_cell")
      return node.attrs.background === color;
  }
  return false;
}

function linkMark(view: EditorView, href?: string): void {
  const { from, to } = view.state.selection;
  if (from === to) return;
  const markType = view.state.schema.marks.link;
  if (!markType) return;
  if (href === undefined || !href.trim()) {
    if (!markActive(view, "link")) return;
    view.dispatch(view.state.tr.removeMark(from, to, markType));
    return;
  }
  view.dispatch(
    view.state.tr.addMark(
      from,
      to,
      markType.create({ href: href.trim(), title: null }),
    ),
  );
}

function runMention(view: EditorView, page: PageResult): boolean {
  const current = editorMenuTrigger(view.state);
  if (!view.editable || current?.kind !== "mention") return false;
  view.dispatch(
    insertPageMention(view.state.tr, current.from, page, current.to),
  );
  view.focus();
  return true;
}

type DiagramNodeView = NodeView & { refresh: () => void };

function diagramView(
  initial: ProseMirrorNode,
  view: EditorView,
  getPos: () => number | undefined,
  callbacks: () => Pick<LyoEditorProps, "readOnly" | "renderDiagram">,
  onDestroy: () => void,
): DiagramNodeView {
  const dom = document.createElement("section");
  dom.className = "lyo-diagram-block";
  dom.dataset.type = "diagram-slot";
  dom.contentEditable = "false";

  const controls = document.createElement("div");
  controls.className = "lyo-diagram-block__controls";
  const engine = document.createElement("select");
  engine.setAttribute("aria-label", "图表引擎");
  engine.add(
    new (document.defaultView?.Option ?? Option)("Mermaid", "mermaid"),
  );
  engine.add(
    new (document.defaultView?.Option ?? Option)("PlantUML", "plantuml"),
  );
  const mode = document.createElement("select");
  mode.setAttribute("aria-label", "图表视图");
  mode.add(new (document.defaultView?.Option ?? Option)("分栏", "split"));
  mode.add(new (document.defaultView?.Option ?? Option)("仅预览", "preview"));
  mode.add(new (document.defaultView?.Option ?? Option)("仅源码", "source"));
  controls.append(engine, mode);

  const panels = document.createElement("div");
  panels.className = "lyo-diagram-block__panels";
  const source = document.createElement("textarea");
  source.className = "lyo-diagram-block__source";
  source.spellcheck = false;
  source.setAttribute("aria-label", "图表源码");
  const preview = document.createElement("div");
  preview.className = "lyo-diagram-block__preview";
  preview.setAttribute("aria-label", "图表预览");
  const error = document.createElement("p");
  error.className = "lyo-diagram-block__error";
  error.setAttribute("role", "status");
  error.hidden = true;
  panels.append(source, preview);
  dom.append(controls, panels, error);

  let node = initial;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let visible = false;
  let lastRequest: LyoEditorProps["renderDiagram"];
  let lastEngine = "";
  let lastSource = "";

  const updateVisibility = () => {
    controls.hidden = Boolean(callbacks().readOnly);
    const selectedMode = controls.hidden ? "preview" : mode.value;
    panels.dataset.mode = selectedMode;
    source.hidden = selectedMode === "preview";
    preview.hidden = selectedMode === "source";
  };

  const syncAttributes = () => {
    engine.value = node.attrs.engine === "plantuml" ? "plantuml" : "mermaid";
    dom.dataset.engine = engine.value;
    const value = String(node.attrs.source ?? "");
    if (source.value !== value) source.value = value;
  };

  const showError = (message: string) => {
    error.textContent = message;
    error.hidden = !message;
  };

  const renderNow = async () => {
    const render = callbacks().renderDiagram;
    if (!visible || !render || preview.hidden) return;
    if (
      lastRequest === render &&
      lastEngine === engine.value &&
      lastSource === source.value
    )
      return;
    lastRequest = render;
    lastEngine = engine.value;
    lastSource = source.value;
    const version = ++generation;
    if (!source.value.trim()) {
      preview.replaceChildren();
      showError("");
      return;
    }
    try {
      const result = await render({
        engine: engine.value === "plantuml" ? "plantuml" : "mermaid",
        source: source.value,
      });
      if (version !== generation) return;
      if (result.error) {
        showError(
          result.errorLine
            ? `第 ${result.errorLine} 行 · ${result.error}`
            : result.error,
        );
      } else {
        preview.innerHTML = result.svg;
        showError("");
      }
    } catch (reason) {
      if (version === generation)
        showError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const schedule = () => {
    lastRequest = undefined;
    generation += 1;
    clearTimeout(timer);
    if (visible) timer = setTimeout(renderNow, 250);
  };

  const updateNode = (attrs: Record<string, unknown>) => {
    const position = getPos();
    if (position === undefined || !view.editable || callbacks().readOnly)
      return;
    const latest = view.state.doc.nodeAt(position);
    if (latest?.type === node.type) {
      view.dispatch(
        view.state.tr.setNodeMarkup(position, undefined, {
          ...latest.attrs,
          ...attrs,
        }),
      );
    }
  };

  syncAttributes();
  updateVisibility();
  source.addEventListener("input", () => updateNode({ source: source.value }));
  engine.addEventListener("change", () => updateNode({ engine: engine.value }));
  mode.addEventListener("change", () => {
    updateVisibility();
    if (!preview.hidden) void renderNow();
  });

  const observer =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver(
          (entries) => {
            if (visible || !entries.some((entry) => entry.isIntersecting))
              return;
            visible = true;
            observer?.disconnect();
            void renderNow();
          },
          { rootMargin: "240px" },
        )
      : undefined;
  if (observer) {
    observer.observe(dom);
  } else {
    visible = true;
    void renderNow();
  }

  return {
    dom,
    update(next) {
      if (next.type !== node.type) return false;
      const changed =
        next.attrs.engine !== node.attrs.engine ||
        next.attrs.source !== node.attrs.source;
      node = next;
      if (changed) {
        syncAttributes();
        schedule();
      }
      return true;
    },
    stopEvent: (event) =>
      event.target === source ||
      event.target === engine ||
      event.target === mode,
    ignoreMutation: () => true,
    refresh() {
      updateVisibility();
      void renderNow();
    },
    destroy() {
      observer?.disconnect();
      clearTimeout(timer);
      generation += 1;
      onDestroy();
    },
  };
}

export function LyoEditor({
  docId,
  initialSnapshot,
  remoteUpdate,
  readOnly = false,
  widthMode = "standard",
  onLocalUpdate,
  onQueryPages,
  onOutlineChange,
  renderDiagramSlot,
  renderDiagram,
}: LyoEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const diagramViews = useRef(new Set<DiagramNodeView>());
  const queueRef = useRef<ImeRemoteUpdateQueue | null>(null);
  const callbacks = useRef({
    onLocalUpdate,
    onOutlineChange,
    onQueryPages,
    renderDiagramSlot,
    renderDiagram,
    readOnly,
  });
  callbacks.current = {
    onLocalUpdate,
    onOutlineChange,
    onQueryPages,
    renderDiagramSlot,
    renderDiagram,
    readOnly,
  };
  const [selectionActive, setSelectionActive] = useState(false);
  const [tableActive, setTableActive] = useState(false);
  const [composing, setComposing] = useState(false);
  const [linkEditor, setLinkEditor] = useState<string | null>(null);
  const [colorPopover, setColorPopover] = useState<
    "text" | "background" | "cell" | null
  >(null);
  const [hoverHandle, setHoverHandle] =
    useState<ReturnType<typeof blockHandlePosition>>(null);
  const [menu, setMenu] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const activeIndexRef = useRef(0);
  const menuIdRef = useRef(`lyo-menu-${Math.random().toString(36).slice(2)}`);
  const [trigger, setTrigger] = useState<{
    value: MenuTrigger;
    top: number;
    left: number;
  }>();
  const results = useRef<
    { trigger: MenuTrigger; pages: PageResult[] } | undefined
  >(undefined);
  const [pages, setPages] = useState<PageResult[]>([]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: A new page owns a new local peer even if its snapshot is unchanged.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const schema = createEditorSchema();
    const session = createLoroSession();
    if (initialSnapshot instanceof Uint8Array)
      session.doc.import(initialSnapshot);
    const queue = new ImeRemoteUpdateQueue(session.doc);
    queueRef.current = queue;
    setTrigger(undefined);
    results.current = undefined;
    const state = EditorState.create({
      schema,
      doc: initialDocument(initialSnapshot, schema),
      plugins: [
        createSlashMenuPlugin(
          (value) => {
            activeIndexRef.current = 0;
            setActiveIndex(0);
            results.current = undefined;
            setPages([]);
            if (!value) {
              setTrigger(undefined);
              return;
            }
            const bounds = (host.parentElement ?? host).getBoundingClientRect();
            const caret = safeCoords(view, value.from) ?? {
              top: 0,
              left: 0,
              bottom: 0,
            };
            setTrigger({
              value,
              top: caret.bottom - bounds.top,
              left: caret.left - bounds.left,
            });
          },
          (value) => {
            if (value.kind === "mention") {
              const page =
                results.current?.trigger === value
                  ? results.current.pages[activeIndexRef.current]
                  : undefined;
              return page ? runMention(view, page) : false;
            }
            const item = visibleSlashMenu(value.query)[activeIndexRef.current];
            return item
              ? executeSlashCommand(
                  view.state,
                  (tr) => view.dispatch(tr),
                  item.label,
                )
              : false;
          },
          (delta, value) => {
            const items =
              value.kind === "slash"
                ? visibleSlashMenu(value.query)
                : (results.current?.pages ?? []);
            if (!items.length) return false;
            const next =
              (activeIndexRef.current + delta + items.length) % items.length;
            activeIndexRef.current = next;
            setActiveIndex(next);
            return true;
          },
        ),
        createEditorKeymap(),
        createMarkdownInputRulesPlugin(schema),
        ...createLoroPlugins(session),
      ],
    });
    if (initialSnapshot && !(initialSnapshot instanceof Uint8Array))
      updateLoroToPmState(session.doc as LoroDocType, new Map(), state);

    function peerVersion() {
      const version = session.doc.oplogVersion();
      const counter = version.get(session.peerId);
      version.free();
      return counter;
    }

    const views = diagramViews.current;
    const view = new EditorView(host, {
      state,
      editable: () => !callbacks.current.readOnly,
      handlePaste(view, event) {
        if (!view.editable) return false;
        const clipboard = event.clipboardData;
        if (!clipboard) return false;
        const result = normalizeClipboardPayload(
          {
            html: clipboard.getData("text/html"),
            text: clipboard.getData("text/plain"),
          },
          schema,
        );
        view.dispatch(view.state.tr.replaceSelection(result.slice));
        return true;
      },
      nodeViews: {
        task_item: taskItemView,
        diagram(node, view, getPos) {
          const slot = callbacks.current.renderDiagramSlot;
          if (!callbacks.current.renderDiagram && slot) {
            const dom = document.createElement("div");
            dom.dataset.type = "diagram-slot";
            dom.dataset.engine = String(node.attrs.engine ?? "mermaid");
            const rendered = slot(node);
            dom.textContent =
              typeof rendered === "string"
                ? rendered
                : String(node.attrs.source ?? "");
            return { dom };
          }
          const diagram = diagramView(
            node,
            view,
            getPos,
            () => callbacks.current,
            () => views.delete(diagram),
          );
          views.add(diagram);
          return diagram;
        },
      },
      dispatchTransaction(transaction) {
        const meta = transaction.getMeta(loroSyncPluginKey);
        const sync =
          meta?.type === "update-state" || meta?.type === "non-local-updates";
        if (callbacks.current.readOnly && transaction.docChanged && !sync)
          return;
        const before =
          transaction.docChanged && !sync ? peerVersion() : undefined;
        const next = view.state.apply(transaction);
        view.updateState(next);
        setSelectionActive(!next.selection.empty);
        setTableActive(isInTable(next));
        if (transaction.docChanged) {
          callbacks.current.onOutlineChange?.(outlineOf(next.doc));
          if (!sync && before !== peerVersion())
            callbacks.current.onLocalUpdate?.(
              session.doc.export({ mode: "update" }),
            );
        }
      },
    });
    viewRef.current = view;
    if (!(initialSnapshot instanceof Uint8Array))
      callbacks.current.onOutlineChange?.(outlineOf(view.state.doc));
    setTableActive(isInTable(view.state));
    const onCompositionStart = () => {
      setComposing(true);
      queue.compositionStart();
    };
    let compositionEnd: ReturnType<typeof setTimeout>;
    const onCompositionEnd = () => {
      // Allow ProseMirror to read the composed text and run the input rule first.
      compositionEnd = setTimeout(() => {
        if (!view.composing) {
          queue.compositionEnd();
          setComposing(false);
        }
      }, 0);
    };
    host.addEventListener("compositionstart", onCompositionStart);
    host.addEventListener("compositionend", onCompositionEnd);
    return () => {
      clearTimeout(compositionEnd);
      host.removeEventListener("compositionstart", onCompositionStart);
      host.removeEventListener("compositionend", onCompositionEnd);
      loroSyncPluginKey.getState(view.state)?.docSubscription?.();
      view.destroy();
      viewRef.current = null;
      queueRef.current = null;
    };
  }, [docId, initialSnapshot]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The incoming update also applies when the local session is replaced.
  useEffect(() => {
    if (remoteUpdate) queueRef.current?.receive(remoteUpdate);
  }, [docId, initialSnapshot, remoteUpdate]);

  useEffect(() => {
    viewRef.current?.setProps({ editable: () => !readOnly });
    hostRef.current
      ?.querySelectorAll<HTMLInputElement>('li[data-type="task-item"] > input')
      .forEach((checkbox) => {
        checkbox.disabled = readOnly;
      });
  }, [readOnly]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: These props change the rendering context of existing node views.
  useEffect(() => {
    for (const diagram of diagramViews.current) diagram.refresh();
  }, [readOnly, renderDiagram]);

  useEffect(() => {
    const current = trigger?.value;
    const search = callbacks.current.onQueryPages;
    if (current?.kind !== "mention" || !search) return;
    let stale = false;
    void Promise.resolve()
      .then(() => search(current.query, current.heading))
      .then(
        (matches) => {
          if (stale) return;
          results.current = { trigger: current, pages: matches };
          setPages(matches);
        },
        () => {
          if (!stale) setPages([]);
        },
      );
    return () => {
      stale = true;
    };
  }, [trigger]);

  useEffect(() => {
    const dom = viewRef.current?.dom;
    if (!dom) return;
    if (!trigger || readOnly) {
      dom.removeAttribute("aria-activedescendant");
      dom.removeAttribute("aria-controls");
      return;
    }
    dom.setAttribute("aria-controls", menuIdRef.current);
    dom.setAttribute(
      "aria-activedescendant",
      `${menuIdRef.current}-item-${activeIndex}`,
    );
  }, [activeIndex, readOnly, trigger]);

  useEffect(() => {
    if (!menu && !colorPopover) return;
    const shell = hostRef.current?.parentElement;
    if (!shell) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMenu(false);
      setColorPopover(null);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && shell.contains(event.target)) return;
      setMenu(false);
      setColorPopover(null);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [colorPopover, menu]);

  const selectedBlockIndex = (state: EditorState): number => {
    let offset = 0;
    for (let index = 0; index < state.doc.childCount; index += 1) {
      const node = state.doc.child(index);
      if (state.selection.from <= offset + node.nodeSize) return index;
      offset += node.nodeSize;
    }
    return Math.max(0, state.doc.childCount - 1);
  };

  const runSlash = (label: string) => {
    const view = viewRef.current;
    if (!view?.editable || editorMenuTrigger(view.state)?.kind !== "slash")
      return;
    if (executeSlashCommand(view.state, (tr) => view.dispatch(tr), label))
      view.focus();
  };

  const currentView = viewRef.current;
  const shouldShowPill = Boolean(
    currentView &&
      selectionActive &&
      !readOnly &&
      !composing &&
      !trigger &&
      !tableActive &&
      !currentView.state.selection.empty &&
      !(currentView.state.selection instanceof NodeSelection) &&
      !currentView.state.selection.$from.parent.type.spec.code &&
      currentView.state.selection.$from.parent.type.name !== "diagram" &&
      currentView.state.selection.$from.parent.type.name !== "math_block",
  );
  const showTableBar = Boolean(
    tableActive &&
      !readOnly &&
      !composing &&
      !trigger &&
      currentView &&
      (currentView.state.selection.empty ||
        currentView.state.selection instanceof CellSelection),
  );
  const handlePosition =
    hoverHandle ??
    (currentView
      ? blockHandlePosition(currentView, currentView.state.selection.from)
      : null);
  const shellRect = currentView?.dom
    .closest<HTMLElement>(".lyo-editor__shell")
    ?.getBoundingClientRect();
  const toShellBox = (box: ReturnType<typeof safeCoords>) =>
    box && shellRect
      ? {
          ...box,
          top: box.top - shellRect.top,
          bottom: box.bottom - shellRect.top,
          left: box.left - shellRect.left,
          right: box.right - shellRect.left,
        }
      : box;
  const selectionAnchor =
    currentView && shouldShowPill
      ? toShellBox(safeCoords(currentView, currentView.state.selection.from))
      : null;
  const shellSize = {
    width: Math.max(1, shellRect?.width ?? 900),
    height: Math.max(1, shellRect?.height ?? 900),
  };
  const pillPosition = selectionAnchor
    ? placeAbove(
        selectionAnchor,
        { width: 420, height: 42 },
        shellSize,
        shellSize,
      )
    : { top: 0, left: 0 };
  const tableAnchor =
    currentView && showTableBar
      ? (() => {
          const selection = currentView.state.selection;
          const anchorPos =
            selection instanceof CellSelection
              ? selection.$anchorCell.pos
              : selection.from;
          let table: HTMLTableElement | null = null;
          try {
            const domAtAnchor = currentView.domAtPos(anchorPos).node;
            const anchorElement =
              domAtAnchor instanceof HTMLElement
                ? domAtAnchor
                : domAtAnchor.parentElement;
            table =
              anchorElement?.closest("table") ??
              currentView.dom.querySelector("table");
          } catch {
            table = currentView.dom.querySelector("table");
          }
          const rect = table?.getBoundingClientRect();
          if (rect && shellRect) {
            return {
              top: rect.top - shellRect.top,
              bottom: rect.bottom - shellRect.top,
              left: rect.left - shellRect.left,
              right: rect.right - shellRect.left,
              width: rect.width,
              height: rect.height,
            };
          }
          return toShellBox(
            safeCoords(currentView, currentView.state.selection.from),
          );
        })()
      : null;
  const tablePosition = tableAnchor
    ? placeAbove(tableAnchor, { width: 520, height: 42 }, shellSize, shellSize)
    : { top: 0, left: 0 };
  const pillView = currentView;
  const tableView = currentView;

  const runTableCommand = (
    command: (
      state: EditorState,
      dispatch?: (transaction: import("prosemirror-state").Transaction) => void,
    ) => boolean,
  ) => {
    const view = viewRef.current;
    if (!view || readOnly) return;
    command(view.state, (transaction) => view.dispatch(transaction));
  };
  const runBlockAction = (
    action: (
      state: EditorState,
      index: number,
    ) => import("prosemirror-state").Transaction | null,
  ) => {
    const view = viewRef.current;
    if (!view || readOnly) return;
    const transaction = action(view.state, selectedBlockIndex(view.state));
    if (transaction) view.dispatch(transaction);
    view.focus();
    setMenu(false);
  };
  const runBlockColor = (
    color: (typeof semanticColors)[number],
    background = false,
  ) => {
    const view = viewRef.current;
    if (!view || readOnly) return;
    const transaction = setBlockSemanticColorTransaction(
      view.state,
      selectedBlockIndex(view.state),
      color,
      background,
    );
    if (transaction) view.dispatch(transaction);
    setMenu(false);
  };
  const insertGutterBlock = (before = false) => {
    const view = viewRef.current;
    if (!view || readOnly) return;
    const index = selectedBlockIndex(view.state);
    const node = view.state.doc.child(index);
    let offset = 0;
    for (let current = 0; current < index; current += 1)
      offset += view.state.doc.child(current).nodeSize;
    const position = before ? offset : offset + node.nodeSize;
    const paragraph = view.state.schema.nodes.paragraph.createAndFill();
    if (!paragraph) return;
    const tr = view.state.tr.insert(position, paragraph);
    const cursor = position + 1;
    tr.setSelection(TextSelection.create(tr.doc, cursor));
    view.dispatch(tr.insertText("/"));
    view.focus();
  };
  const commandDisabled = (
    command: (
      state: EditorState,
      dispatch?: (transaction: import("prosemirror-state").Transaction) => void,
    ) => boolean,
  ) => {
    const view = viewRef.current;
    if (!view) return true;
    try {
      return !command(view.state);
    } catch {
      return true;
    }
  };
  const commandButton = (
    command: (
      state: EditorState,
      dispatch?: (transaction: import("prosemirror-state").Transaction) => void,
    ) => boolean,
    name: string,
    icon: Parameters<typeof Icon>[0]["name"],
    pressed?: boolean,
  ) => (
    <button
      type="button"
      aria-label={name}
      data-tooltip={name}
      aria-pressed={pressed}
      disabled={commandDisabled(command)}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => runTableCommand(command)}
    >
      <Icon name={icon} />
    </button>
  );
  const conversionOptions: ReadonlyArray<{
    type: string;
    label: string;
    attrs?: Record<string, unknown>;
  }> = [
    { type: "paragraph", label: "文本" },
    { type: "heading", label: "标题 1", attrs: { level: 1 } },
    { type: "heading", label: "标题 2", attrs: { level: 2 } },
    { type: "heading", label: "标题 3", attrs: { level: 3 } },
    { type: "bullet_list", label: "项目符号列表" },
    { type: "ordered_list", label: "编号列表" },
    { type: "task_list", label: "待办" },
    { type: "blockquote", label: "引用" },
    { type: "code_block", label: "代码块" },
    { type: "callout", label: "提示框" },
  ] as const;
  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const view = viewRef.current;
    if (!view || readOnly || composing || trigger) return;
    const target = event.target as HTMLElement | null;
    const block = target?.closest<HTMLElement>(".ProseMirror > *");
    if (!block || !view.dom.contains(block)) return;
    try {
      const pos = view.posAtDOM(block, 0);
      setHoverHandle(blockHandlePosition(view, pos));
    } catch {
      setHoverHandle(null);
    }
  };
  return (
    <div
      className="lyo-editor__shell"
      onPointerLeave={() => {
        if (!menu) setHoverHandle(null);
      }}
    >
      {shouldShowPill && pillView && (
        <div
          className="lyo-editor__toolbar lyo-pill"
          role="toolbar"
          aria-label="文本格式"
          data-fallback={!selectionAnchor ? "true" : undefined}
          style={{
            insetBlockStart: pillPosition.top,
            insetInlineStart: pillPosition.left,
          }}
        >
          {(["bold", "italic", "underline", "strike", "code"] as const).map(
            (mark) => (
              <button
                key={mark}
                type="button"
                aria-label={
                  {
                    bold: "粗体",
                    italic: "斜体",
                    underline: "下划线",
                    strike: "删除线",
                    code: "行内代码",
                  }[mark]
                }
                aria-pressed={markActive(pillView, mark)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => toggleMark(pillView, mark)}
              >
                <Icon name={mark} />
              </button>
            ),
          )}
          <button
            type="button"
            aria-label="链接"
            aria-pressed={markActive(pillView, "link")}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              if (markActive(pillView, "link")) {
                linkMark(pillView);
                setLinkEditor(null);
              } else setLinkEditor("");
            }}
          >
            <Icon name="link" />
          </button>
          {linkEditor !== null && (
            <input
              aria-label="链接地址"
              value={linkEditor}
              placeholder="输入链接地址"
              onMouseDown={(event) => event.stopPropagation()}
              onChange={(event) => setLinkEditor(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setLinkEditor(null);
                if (event.key === "Enter") {
                  linkMark(pillView, linkEditor);
                  setLinkEditor(null);
                }
              }}
            />
          )}
          <button
            type="button"
            aria-label="文字颜色"
            aria-haspopup="dialog"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() =>
              setColorPopover(colorPopover === "text" ? null : "text")
            }
          >
            <Icon name="text-color" />
          </button>
          {colorPopover === "text" && (
            <div
              className="lyo-popover lyo-color-popover"
              role="dialog"
              aria-label="颜色"
            >
              <div role="radiogroup" aria-label="文字颜色">
                {semanticColors.map((color) => (
                  <button
                    key={`text-${color}`}
                    className="lyo-swatch"
                    type="button"
                    role="radio"
                    aria-label={semanticColorLabels[color]}
                    data-color={color}
                    aria-checked={semanticMarkActive(
                      pillView,
                      "text_color",
                      color,
                    )}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() =>
                      toggleMark(pillView, "text_color", { color })
                    }
                  />
                ))}
              </div>
            </div>
          )}
          <button
            type="button"
            aria-label="背景颜色"
            aria-haspopup="dialog"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() =>
              setColorPopover(
                colorPopover === "background" ? null : "background",
              )
            }
          >
            <Icon name="highlight" />
          </button>
          {colorPopover === "background" && (
            <div
              className="lyo-popover lyo-color-popover"
              role="dialog"
              aria-label="颜色"
            >
              <div role="radiogroup" aria-label="背景颜色">
                {semanticColors.map((color) => (
                  <button
                    key={`bg-${color}`}
                    className="lyo-swatch"
                    type="button"
                    role="radio"
                    aria-label={semanticColorLabels[color]}
                    data-color={color}
                    aria-checked={semanticMarkActive(
                      pillView,
                      "bg_color",
                      color,
                    )}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => toggleMark(pillView, "bg_color", { color })}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      {showTableBar && (
        <div
          className="lyo-editor__toolbar lyo-editor__table-toolbar lyo-table-bar"
          role="toolbar"
          aria-label="表格操作"
          data-fallback={!tableAnchor ? "true" : undefined}
          style={{
            insetBlockStart: tablePosition.top,
            insetInlineStart: tablePosition.left,
          }}
        >
          {commandButton(addRowBefore, "在上方插入行", "row-above")}
          {commandButton(addRowAfter, "在下方插入行", "row-below")}
          {commandButton(addColumnBefore, "在左侧插入列", "col-left")}
          {commandButton(addColumnAfter, "在右侧插入列", "col-right")}
          {commandButton(deleteRow, "删除行", "row-delete")}
          {commandButton(deleteColumn, "删除列", "col-delete")}
          {commandButton(mergeSelectedCells, "合并单元格", "merge")}
          {commandButton(splitSelectedCell, "拆分单元格", "split")}
          <button
            type="button"
            aria-label="切换标题行"
            data-tooltip="切换标题行"
            aria-pressed={
              tableView ? tableHeaderActive(tableView, "row") : false
            }
            disabled={commandDisabled(toggleHeaderRow)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => runTableCommand(toggleHeaderRow)}
          >
            <Icon name="header-row" />
          </button>
          <button
            type="button"
            aria-label="切换标题列"
            data-tooltip="切换标题列"
            aria-pressed={
              tableView ? tableHeaderActive(tableView, "column") : false
            }
            disabled={commandDisabled(toggleHeaderColumn)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => runTableCommand(toggleHeaderColumn)}
          >
            <Icon name="header-col" />
          </button>
          <button
            type="button"
            aria-label="单元格背景"
            aria-haspopup="dialog"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() =>
              setColorPopover(colorPopover === "cell" ? null : "cell")
            }
          >
            <Icon name="paint" />
          </button>
          {colorPopover === "cell" && (
            <div
              className="lyo-popover lyo-color-popover"
              role="dialog"
              aria-label="单元格背景"
            >
              <div role="radiogroup" aria-label="单元格背景">
                {semanticColors.map((color) => (
                  <button
                    key={`cell-${color}`}
                    className="lyo-swatch"
                    type="button"
                    role="radio"
                    aria-label={semanticColorLabels[color]}
                    data-color={color}
                    aria-checked={
                      tableView
                        ? tableBackgroundActive(tableView, color)
                        : false
                    }
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() =>
                      runTableCommand((state, dispatch) =>
                        setCellBackground(state, dispatch, color),
                      )
                    }
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      {trigger && !readOnly && (
        <div
          className="lyo-editor__menu lyo-slash"
          id={menuIdRef.current}
          role="menu"
          aria-label={trigger.value.kind === "slash" ? "插入块" : "页面引用"}
          style={{
            insetBlockStart: trigger.top,
            insetInlineStart: trigger.left,
          }}
        >
          {trigger.value.kind === "slash"
            ? (() => {
                const items = visibleSlashMenu(trigger.value.query);
                const grouped = !trigger.value.query.trim();
                if (!grouped)
                  return items.map((item, index) => (
                    <button
                      id={`${menuIdRef.current}-item-${index}`}
                      type="button"
                      role="menuitem"
                      key={item.label}
                      aria-current={index === activeIndex ? "true" : undefined}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => runSlash(item.label)}
                    >
                      {item.icon && <Icon name={item.icon} />}
                      <span>{item.label}</span>
                      {item.hint && <small>{item.hint}</small>}
                    </button>
                  ));
                return (["basic", "list", "diagram", "layout"] as const).map(
                  (group) => {
                    const groupItems = items.filter(
                      (item) => (item.group ?? "basic") === group,
                    );
                    if (!groupItems.length) return null;
                    return (
                      <div className="lyo-slash__group" key={group}>
                        <div className="lyo-slash__group-label">
                          {slashMenuGroupLabels[group]}
                        </div>
                        {groupItems.map((item) => {
                          const index = items.indexOf(item);
                          return (
                            <button
                              id={`${menuIdRef.current}-item-${index}`}
                              type="button"
                              role="menuitem"
                              key={item.label}
                              aria-current={
                                index === activeIndex ? "true" : undefined
                              }
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => runSlash(item.label)}
                            >
                              {item.icon && <Icon name={item.icon} />}
                              <span>{item.label}</span>
                              {item.hint && <small>{item.hint}</small>}
                            </button>
                          );
                        })}
                      </div>
                    );
                  },
                );
              })()
            : pages.map((page, index) => (
                <button
                  id={`${menuIdRef.current}-item-${index}`}
                  type="button"
                  role="menuitem"
                  key={JSON.stringify([page.pageId, page.heading])}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() =>
                    viewRef.current && runMention(viewRef.current, page)
                  }
                >
                  {page.label}
                </button>
              ))}
        </div>
      )}
      {!readOnly &&
        !composing &&
        !trigger &&
        !shouldShowPill &&
        handlePosition && (
          <div
            className="lyo-gutter"
            style={{
              insetBlockStart: handlePosition.top,
              insetInlineStart: handlePosition.left,
            }}
          >
            <button
              type="button"
              aria-label="插入块"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => insertGutterBlock(event.altKey)}
            >
              <Icon name="plus" />
            </button>
            <button
              className="lyo-editor__block-handle"
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setMenu((current) => !current)}
              aria-label="块操作"
            >
              <Icon name="grip" />
            </button>
          </div>
        )}
      {menu && !readOnly && (
        <div
          className="lyo-popover lyo-editor__block-menu"
          role="menu"
          style={
            handlePosition
              ? {
                  insetBlockStart: handlePosition.top,
                  insetInlineStart: handlePosition.left + 48,
                }
              : undefined
          }
          onMouseDown={(event) => {
            if (event.target instanceof HTMLButtonElement)
              event.preventDefault();
          }}
        >
          <div
            className="lyo-editor__block-convert"
            role="group"
            aria-label="转换为"
          >
            {conversionOptions.map((option) => {
              const view = viewRef.current;
              const transaction = view
                ? convertBlockTransaction(
                    view.state,
                    selectedBlockIndex(view.state),
                    option.type,
                    (option as { attrs?: Record<string, unknown> }).attrs,
                  )
                : null;
              return (
                <button
                  key={`${option.type}-${(option as { attrs?: { level?: number } }).attrs?.level ?? ""}`}
                  type="button"
                  role="menuitem"
                  disabled={!transaction}
                  onClick={() => {
                    const current = viewRef.current;
                    if (!current) return;
                    const next = convertBlockTransaction(
                      current.state,
                      selectedBlockIndex(current.state),
                      option.type,
                      (option as { attrs?: Record<string, unknown> }).attrs,
                    );
                    if (next) current.dispatch(next);
                    setMenu(false);
                  }}
                >
                  转换为{option.label}
                </button>
              );
            })}
          </div>
          <div
            className="lyo-editor__block-colors"
            role="group"
            aria-label="块颜色"
          >
            {semanticColors.map((color) => (
              <button
                key={color}
                className="lyo-swatch"
                type="button"
                role="radio"
                aria-label={semanticColorLabels[color]}
                data-color={color}
                onClick={() => runBlockColor(color)}
              />
            ))}
          </div>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const view = viewRef.current;
              if (view)
                navigator.clipboard?.writeText(
                  copyBlockLink(
                    view.state,
                    selectedBlockIndex(view.state),
                    docId,
                  ),
                );
              setMenu(false);
            }}
          >
            复制块链接
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => runBlockAction(duplicateBlockTransaction)}
          >
            创建副本
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() =>
              runBlockAction((state, index) =>
                moveBlockTransaction(state, index, index - 1),
              )
            }
          >
            上移
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() =>
              runBlockAction((state, index) =>
                moveBlockTransaction(state, index, index + 1),
              )
            }
          >
            下移
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => runBlockAction(deleteBlockTransaction)}
          >
            删除
          </button>
        </div>
      )}
      <div
        className={`lyo-editor lyo-editor--${widthMode}`}
        data-doc-id={docId}
        data-read-only={readOnly ? "true" : "false"}
        ref={hostRef}
        onPointerMove={handlePointerMove}
        data-diagram-slot={renderDiagramSlot ? "custom" : "default"}
      />
    </div>
  );
}
