import {
  type LoroDocType,
  loroSyncPluginKey,
  updateLoroToPmState,
} from "loro-prosemirror";
import type { Node as ProseMirrorNode } from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import { isInTable } from "prosemirror-tables";
import { EditorView, type NodeView } from "prosemirror-view";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import {
  deleteBlockTransaction,
  duplicateBlockTransaction,
} from "./blockActions";
import { normalizeClipboardPayload } from "./clipboardNormalizer";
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
  filterSlashMenu,
  type MenuTrigger,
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
  const active = view.state.doc.rangeHasMark(from, to, markType);
  view.dispatch(
    active
      ? view.state.tr.removeMark(from, to, markType)
      : view.state.tr.addMark(from, to, markType.create(attrs)),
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
  const [menu, setMenu] = useState(false);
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
            results.current = undefined;
            setPages([]);
            if (!value) {
              setTrigger(undefined);
              return;
            }
            const bounds = (host.parentElement ?? host).getBoundingClientRect();
            const caret = view.coordsAtPos(value.from);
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
                  ? results.current.pages[0]
                  : undefined;
              return page ? runMention(view, page) : false;
            }
            const item = filterSlashMenu(value.query)[0];
            return item
              ? executeSlashCommand(
                  view.state,
                  (tr) => view.dispatch(tr),
                  item.label,
                )
              : false;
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
    const onCompositionStart = () => queue.compositionStart();
    let compositionEnd: ReturnType<typeof setTimeout>;
    const onCompositionEnd = () => {
      // Allow ProseMirror to read the composed text and run the input rule first.
      compositionEnd = setTimeout(() => {
        if (!view.composing) queue.compositionEnd();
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

  const runSlash = (label: string) => {
    const view = viewRef.current;
    if (!view?.editable || editorMenuTrigger(view.state)?.kind !== "slash")
      return;
    if (executeSlashCommand(view.state, (tr) => view.dispatch(tr), label))
      view.focus();
  };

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
  const selectedBlockIndex = (state: EditorState): number => {
    let offset = 0;
    for (let index = 0; index < state.doc.childCount; index += 1) {
      const node = state.doc.child(index);
      if (state.selection.from <= offset + node.nodeSize) return index;
      offset += node.nodeSize;
    }
    return Math.max(0, state.doc.childCount - 1);
  };
  const runBlockAction = (
    action: typeof duplicateBlockTransaction | typeof deleteBlockTransaction,
  ) => {
    const view = viewRef.current;
    if (!view || readOnly) return;
    view.dispatch(action(view.state, selectedBlockIndex(view.state)));
    view.focus();
    setMenu(false);
  };
  return (
    <div className="lyo-editor__shell">
      {selectionActive && !readOnly && (
        <div className="lyo-editor__toolbar" role="toolbar">
          <button
            type="button"
            onClick={() =>
              viewRef.current && toggleMark(viewRef.current, "bold")
            }
          >
            粗体
          </button>
          <button
            type="button"
            onClick={() =>
              viewRef.current && toggleMark(viewRef.current, "italic")
            }
          >
            斜体
          </button>
          <button
            type="button"
            onClick={() =>
              viewRef.current && toggleMark(viewRef.current, "underline")
            }
          >
            下划线
          </button>
          <button
            type="button"
            onClick={() =>
              viewRef.current && toggleMark(viewRef.current, "strike")
            }
          >
            删除线
          </button>
          <button
            type="button"
            onClick={() =>
              viewRef.current && toggleMark(viewRef.current, "code")
            }
          >
            代码
          </button>
          {(
            [
              "default",
              "gray",
              "red",
              "orange",
              "yellow",
              "green",
              "blue",
              "purple",
            ] as const
          ).map((color) => (
            <button
              type="button"
              key={color}
              onClick={() =>
                viewRef.current &&
                toggleMark(viewRef.current, "text_color", { color })
              }
            >
              {color}
            </button>
          ))}
        </div>
      )}
      {tableActive && !readOnly && (
        <div
          className="lyo-editor__toolbar lyo-editor__table-toolbar"
          role="toolbar"
          aria-label="表格操作"
        >
          <button
            type="button"
            onClick={() => runTableCommand(mergeSelectedCells)}
          >
            合并
          </button>
          <button
            type="button"
            onClick={() => runTableCommand(splitSelectedCell)}
          >
            拆分
          </button>
          <button type="button" onClick={() => runTableCommand(addRowBefore)}>
            前插行
          </button>
          <button type="button" onClick={() => runTableCommand(addRowAfter)}>
            后插行
          </button>
          <button type="button" onClick={() => runTableCommand(deleteRow)}>
            删行
          </button>
          <button
            type="button"
            onClick={() => runTableCommand(addColumnBefore)}
          >
            前插列
          </button>
          <button type="button" onClick={() => runTableCommand(addColumnAfter)}>
            后插列
          </button>
          <button type="button" onClick={() => runTableCommand(deleteColumn)}>
            删列
          </button>
          <button
            type="button"
            onClick={() => runTableCommand(toggleHeaderRow)}
          >
            表头行
          </button>
          <button
            type="button"
            onClick={() => runTableCommand(toggleHeaderColumn)}
          >
            表头列
          </button>
          {(
            [
              "default",
              "gray",
              "red",
              "orange",
              "yellow",
              "green",
              "blue",
              "purple",
            ] as const
          ).map((color) => (
            <button
              key={`cell-${color}`}
              type="button"
              onClick={() =>
                runTableCommand((state, dispatch) =>
                  setCellBackground(state, dispatch, color),
                )
              }
            >
              {color}
            </button>
          ))}
        </div>
      )}
      {trigger && !readOnly && (
        <div
          className="lyo-editor__menu"
          role="menu"
          aria-label={trigger.value.kind === "slash" ? "插入块" : "页面引用"}
          style={{
            insetBlockStart: trigger.top,
            insetInlineStart: trigger.left,
          }}
        >
          {trigger.value.kind === "slash"
            ? filterSlashMenu(trigger.value.query).map((item) => (
                <button
                  type="button"
                  role="menuitem"
                  key={item.label}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => runSlash(item.label)}
                >
                  {item.label}
                </button>
              ))
            : pages.map((page) => (
                <button
                  type="button"
                  role="menuitem"
                  key={JSON.stringify([page.pageId, page.heading])}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() =>
                    viewRef.current && runMention(viewRef.current, page)
                  }
                >
                  {page.label}
                  {page.heading && ` # ${page.heading}`}
                </button>
              ))}
        </div>
      )}
      {!readOnly && (
        <button
          className="lyo-editor__block-handle"
          type="button"
          onClick={() => setMenu((current) => !current)}
          aria-label="块操作"
        >
          ⋮⋮
        </button>
      )}
      {menu && !readOnly && (
        <div className="lyo-editor__block-menu" role="menu">
          <button
            type="button"
            onClick={() => {
              const view = viewRef.current;
              if (view) runBlockAction(duplicateBlockTransaction);
            }}
          >
            复制
          </button>
          <button
            type="button"
            onClick={() => {
              const view = viewRef.current;
              if (view) runBlockAction(deleteBlockTransaction);
            }}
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
        data-diagram-slot={renderDiagramSlot ? "custom" : "default"}
      />
    </div>
  );
}
