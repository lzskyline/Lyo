import type { Node as ProseMirrorNode } from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import {
  createLoroPlugins,
  createLoroSession,
  ImeRemoteUpdateQueue,
} from "./index";
import { createMarkdownInputRulesPlugin } from "./inputRules";
import { createEditorKeymap } from "./keymap";
import { insertPageMention } from "./mentions";
import {
  createEditorSchema,
  createEmptyDocument,
  parseDocumentJson,
} from "./schema";
import {
  createSlashMenuPlugin,
  executeSlashCommand,
  type SlashMenuItem,
} from "./slashMenu";
import "./editor.css";

export type EditorWidthMode = "standard" | "wide";
export type PageQuery = (
  query: string,
  heading?: string,
) => Promise<unknown> | unknown;
export type LyoEditorProps = {
  docId: string;
  initialSnapshot?: unknown;
  remoteUpdate?: Uint8Array;
  readOnly?: boolean;
  widthMode?: EditorWidthMode;
  onLocalUpdate?: (update: Uint8Array) => void;
  onQueryPages?: PageQuery;
  onOutlineChange?: (
    outline: Array<{ level: number; text: string; position: number }>,
  ) => void;
  renderDiagramSlot?: (node: ProseMirrorNode) => ReactNode;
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

function outlineOf(
  doc: ProseMirrorNode,
): Array<{ level: number; text: string; position: number }> {
  const outline: Array<{ level: number; text: string; position: number }> = [];
  let position = 0;
  doc.forEach((node) => {
    if (node.type.name === "heading")
      outline.push({
        level: Number(node.attrs.level ?? 1),
        text: node.textContent,
        position,
      });
    position += node.nodeSize;
  });
  return outline;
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
}: LyoEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const queueRef = useRef<ImeRemoteUpdateQueue | null>(null);
  const [selectionActive, setSelectionActive] = useState(false);
  const [slash, setSlash] = useState<{
    query: string;
    items: SlashMenuItem[];
  } | null>(null);
  const [menu, setMenu] = useState(false);
  const [mention, setMention] = useState<{
    query: string;
    heading?: string;
  } | null>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const schema = createEditorSchema();
    const session = createLoroSession();
    if (initialSnapshot instanceof Uint8Array)
      session.doc.import(initialSnapshot);
    const queue = new ImeRemoteUpdateQueue(session.doc);
    queueRef.current = queue;
    const state = EditorState.create({
      schema,
      doc: initialDocument(initialSnapshot, schema),
      plugins: [
        ...createLoroPlugins(session),
        createEditorKeymap(),
        createMarkdownInputRulesPlugin(schema),
        createSlashMenuPlugin(
          (query, items) => setSlash({ query, items }),
          (query, heading) => {
            setMention({ query, heading });
            void onQueryPages?.(query, heading);
          },
        ),
      ],
    });
    let view: EditorView;
    view = new EditorView(host, {
      state,
      editable: () => !readOnly,
      nodeViews: {
        diagram(node) {
          const dom = document.createElement("div");
          dom.dataset.type = "diagram-slot";
          dom.dataset.engine = String(node.attrs.engine ?? "mermaid");
          const rendered = renderDiagramSlot?.(node);
          dom.textContent =
            typeof rendered === "string"
              ? rendered
              : String(node.attrs.source ?? "");
          return { dom };
        },
      },
      dispatchTransaction(transaction) {
        if (readOnly && transaction.docChanged) return;
        const next = view.state.apply(transaction);
        view.updateState(next);
        setSelectionActive(!next.selection.empty);
        if (transaction.docChanged) {
          onOutlineChange?.(outlineOf(next.doc));
          if (!readOnly)
            onLocalUpdate?.(session.doc.export({ mode: "update" }));
        }
      },
    });
    viewRef.current = view;
    if (remoteUpdate) queue.receive(remoteUpdate);
    onOutlineChange?.(outlineOf(state.doc));
    const onCompositionStart = () => queue.compositionStart();
    const onCompositionEnd = () => {
      queue.compositionEnd();
    };
    host.addEventListener("compositionstart", onCompositionStart);
    host.addEventListener("compositionend", onCompositionEnd);
    return () => {
      host.removeEventListener("compositionstart", onCompositionStart);
      host.removeEventListener("compositionend", onCompositionEnd);
      view.destroy();
      viewRef.current = null;
      queueRef.current = null;
    };
  }, [
    initialSnapshot,
    onLocalUpdate,
    onOutlineChange,
    readOnly,
    remoteUpdate,
    onQueryPages,
    renderDiagramSlot,
  ]);

  const runSlash = (item: SlashMenuItem) => {
    const view = viewRef.current;
    if (!view || readOnly) return;
    executeSlashCommand(view.state, (tr) => view.dispatch(tr), item.label);
    setSlash(null);
  };
  const queryPages = async () => {
    const result = await onQueryPages?.(slash?.query ?? "");
    if (!result) return;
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
      {slash && (
        <div className="lyo-editor__menu" role="menu">
          {slash.items.map((item) => (
            <button
              type="button"
              key={`${item.type}-${item.engine ?? ""}`}
              onClick={() => runSlash(item)}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
      {onQueryPages && (
        <button
          className="lyo-editor__page-query"
          type="button"
          onClick={() => void queryPages()}
        >
          页面引用
        </button>
      )}
      {mention && (
        <div className="lyo-editor__menu" role="menu">
          <button
            type="button"
            onClick={() => {
              const view = viewRef.current;
              if (view)
                view.dispatch(
                  insertPageMention(view.state.tr, view.state.selection.from, {
                    pageId: mention.query,
                    label: mention.query,
                    heading: mention.heading,
                  }),
                );
              setMention(null);
            }}
          >
            引用 {mention.query}
          </button>
        </div>
      )}
      <button
        className="lyo-editor__block-handle"
        type="button"
        onClick={() => setMenu((current) => !current)}
        aria-label="块操作"
      >
        ⋮⋮
      </button>
      {menu && (
        <div className="lyo-editor__block-menu" role="menu">
          <button type="button" onClick={() => setMenu(false)}>
            复制
          </button>
          <button type="button" onClick={() => setMenu(false)}>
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
