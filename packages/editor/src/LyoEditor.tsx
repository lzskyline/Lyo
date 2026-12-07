// biome-ignore-all lint/a11y/useSemanticElements: Toolbar color swatches are intentionally button controls with radio semantics.
// biome-ignore-all lint/a11y/useAriaPropsForRole: Swatches provide aria-checked at runtime.

import {
  ATTACHMENT_TOO_LARGE,
  type ContextMenuItem,
  chooseContextMenuAction,
  clipboardMenuItems,
  MAX_ATTACHMENT_BYTES,
  type ShowContextMenu,
} from "@lyo/host-bridge/src/index";
import {
  type LoroDocType,
  loroSyncPluginKey,
  ROOT_DOC_KEY,
  redo,
  undo,
  updateLoroToPmState,
} from "loro-prosemirror";
import { gapCursor } from "prosemirror-gapcursor";
import {
  Fragment,
  type Node as ProseMirrorNode,
  type Schema,
  Slice,
} from "prosemirror-model";
import {
  EditorState,
  NodeSelection,
  Plugin,
  Selection,
  TextSelection,
} from "prosemirror-state";
import { CellSelection, isInTable, selectionCell } from "prosemirror-tables";
import { dropPoint, Transform } from "prosemirror-transform";
import {
  Decoration,
  DecorationSet,
  EditorView,
  type NodeView,
} from "prosemirror-view";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
  Ref,
} from "react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  convertBlockTransaction,
  convertBlockTransactionAtPos,
  copyBlockLink,
  copyBlockLinkAtPos,
  deleteBlockTransaction,
  deleteBlockTransactionAtPos,
  duplicateBlockTransaction,
  duplicateBlockTransactionAtPos,
  insertBlockTransactionAtPos,
  isBlockList,
  listItemAt,
  moveBlockTransaction,
  moveBlockTransactionAtPos,
  setBlockSemanticColorTransaction,
  setBlockSemanticColorTransactionAtPos,
} from "./blockActions";
import {
  type BlockHandleHit,
  type BlockHandleTarget,
  blockHandleLeaveDelay,
  blockHandleLeft,
  blockHandlePosition,
  blockHandleTargetAtDOM,
  blockHandleTargetAtY,
  hoveredBlockHandlePosition,
  listItemHandlePosition,
  posAtCoords,
} from "./blockHandle";
import { createCalloutView, protectCompositionContainers } from "./calloutView";
import { normalizeClipboardPayload } from "./clipboardNormalizer";
import {
  closeCodeEdges,
  projectCodeBlockMarks,
  stripCodeBlockMarks,
} from "./codeBlockContent";
import {
  anchoredMenu,
  codeBlockView,
  controlButton,
  copyButton,
  disableTextCorrection,
} from "./codeBlockView";
import {
  codeCaretDecorations,
  hasCodeCaret,
  watchCodeCaretPosition,
} from "./codeCaret";
import { semanticColorLabels, semanticColors } from "./colors";
import {
  type AttachmentActions,
  type FileAttachmentView,
  fileAttachmentView,
  readFile,
} from "./fileAttachmentView";
import {
  computePosition,
  type Placement,
  type Rect,
  safeCoords,
  visibleBoundary,
  watchFloating,
} from "./floating";
import { createHighlightPlugin } from "./highlight/plugin";
import { Icon, type IconName } from "./Icon";
import { type ImageView, imageView } from "./imageView";
import {
  createLoroPlugins,
  createLoroSession,
  ImeRemoteUpdateQueue,
} from "./index";
import {
  androidCompositionSettleMs,
  createMarkdownInputRulesPlugin,
  ImeInputRuleGuard,
  isAndroidEditor,
} from "./inputRules";
import { createEditorKeymap } from "./keymap";
import { createMathInlinePlugin, mathBlockView } from "./mathView";
import { insertPageMention, type PageResult } from "./mentions";
import {
  createEditorSchema,
  createEmptyDocument,
  normalizeSemanticColor,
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
import { createTextSelectionHighlight } from "./textSelectionHighlight";
import { focusToggleSummary, toggleView } from "./toggleView";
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
export type MobileEditorAction =
  | "h2"
  | "task"
  | "list"
  | "code"
  | "undo"
  | "dismiss";
export type MobileEditorHandle = { act(action: MobileEditorAction): void };

/** Encode a standalone snapshot for the in-memory host. */
export function createCaptureSnapshot(ast: unknown): Uint8Array {
  const session = createLoroSession();
  const schema = createEditorSchema();
  const state = EditorState.create({
    doc: parseDocumentJson(ast, schema),
    plugins: createLoroPlugins(session),
  });
  updateLoroToPmState(session.doc as LoroDocType, new Map(), state);
  return session.doc.export({ mode: "snapshot" });
}

export type LyoEditorProps = {
  mobileEditorRef?: Ref<MobileEditorHandle>;
  docId: string;
  initialSnapshot?: unknown;
  remoteUpdate?: Uint8Array;
  readOnly?: boolean;
  widthMode?: EditorWidthMode;
  /**
   * Reports that the document has local changes. The update is produced lazily:
   * exporting the causal history costs more than the edit itself on a large
   * document, and every export is cumulative, so the consumer can read it when
   * it is ready to persist.
   */
  onLocalUpdate?: (readUpdate: () => Uint8Array) => void;
  onQueryPages?: PageQuery;
  onOutlineChange?: (outline: EditorHeading[]) => void;
  attachments?: AttachmentActions;
  showContextMenu?: ShowContextMenu;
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
      return stripCodeBlockMarks(
        new Transform(parseDocumentJson(snapshot, schema)),
      ).doc;
    } catch {
      return createEmptyDocument(schema);
    }
  }
  return createEmptyDocument(schema);
}

const headingContainers = new WeakMap<Schema, Set<string>>();

/** Node types whose subtree may hold a heading; everything else is skipped. */
function containersOf(schema: Schema): Set<string> {
  const cached = headingContainers.get(schema);
  if (cached) return cached;
  const types = Object.values(schema.nodes);
  const direct = new Map<string, Set<string>>(
    types.map((type) => [
      type.name,
      new Set(
        types
          .filter(
            (candidate) =>
              candidate !== type && type.contentMatch.matchType(candidate),
          )
          .map((candidate) => candidate.name),
      ),
    ]),
  );
  const containers = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const type of types) {
      if (containers.has(type.name)) continue;
      const allowed = direct.get(type.name);
      if (
        allowed?.has("heading") ||
        [...(allowed ?? [])].some((name) => containers.has(name))
      ) {
        containers.add(type.name);
        grew = true;
      }
    }
  }
  headingContainers.set(schema, containers);
  return containers;
}

function outlineOf(doc: ProseMirrorNode): EditorHeading[] {
  const containers = containersOf(doc.type.schema);
  const outline: EditorHeading[] = [];
  doc.descendants((node, position) => {
    if (node.type.name !== "heading") return containers.has(node.type.name);
    const level = Number(node.attrs.level);
    if (level >= 1 && level <= 4 && node.textContent)
      outline.push({ level, text: node.textContent, position });
    return false;
  });
  return outline;
}

function sameOutline(a: EditorHeading[], b: EditorHeading[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (item, index) =>
        item.level === b[index]?.level && item.text === b[index]?.text,
    )
  );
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

type Color = (typeof semanticColors)[number];
type ColorKind = "text" | "background";

function tableBackground(view: EditorView | null): Color | undefined {
  if (!view || !isInTable(view.state)) return;
  const { selection } = view.state;
  const colors = new Set<Color>();
  const readColor = (node: ProseMirrorNode) => {
    colors.add(normalizeSemanticColor(node.attrs.background));
  };
  if (selection instanceof CellSelection) selection.forEachCell(readColor);
  else {
    const cell = selectionCell(view.state).nodeAfter;
    if (cell) readColor(cell);
  }
  return colors.size === 1 ? colors.values().next().value : undefined;
}

function ColorSwatch({
  color,
  kind,
  checked,
  disabled,
  index,
  current,
  onPointerEnter,
  onClick,
  id,
}: {
  color: Color;
  kind: ColorKind;
  checked: boolean;
  disabled?: boolean;
  index?: number;
  current?: boolean;
  onPointerEnter?: () => void;
  onClick: () => void;
  id?: string;
}) {
  const name = semanticColorLabels[color];
  const label =
    kind === "text" ? name : color === "default" ? "无背景" : `${name}背景`;
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: Both runtime roles support aria-checked.
    <button
      id={id}
      type="button"
      className="lyo-color-swatch"
      role={index === undefined ? "radio" : "menuitemradio"}
      tabIndex={index === undefined ? undefined : -1}
      data-index={index}
      data-color={color}
      data-kind={kind}
      data-tooltip={label}
      aria-label={label}
      aria-checked={checked}
      aria-current={current || undefined}
      disabled={disabled}
      onPointerEnter={onPointerEnter}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      A
    </button>
  );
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
type DiagramMode = "source" | "split" | "preview";

function diagramView(
  initial: ProseMirrorNode,
  view: EditorView,
  getPos: () => number | undefined,
  callbacks: () => Pick<LyoEditorProps, "readOnly" | "renderDiagram">,
  onDestroy: () => void,
): DiagramNodeView {
  const document = view.dom.ownerDocument;
  const dom = document.createElement("section");
  dom.className = "lyo-diagram-block";
  dom.dataset.type = "diagram-slot";
  dom.contentEditable = "false";

  const controls = document.createElement("header");
  controls.className = "lyo-diagram-block__controls";
  const engineButton = controlButton(document, "");
  engineButton.setAttribute("aria-label", "图表引擎");
  const engineMenu = document.createElement("div");
  engineMenu.className = "lyo-menu lyo-menu--compact";
  engineMenu.setAttribute("role", "menu");
  engineMenu.setAttribute("aria-label", "选择图表引擎");
  const engineChoices = [
    ["mermaid", "Mermaid"],
    ["plantuml", "PlantUML"],
  ] as const;
  for (const [value, label] of engineChoices) {
    const item = controlButton(document, label);
    item.setAttribute("role", "menuitemradio");
    item.dataset.engine = value;
    item.addEventListener("click", () => {
      closeMenu();
      updateNode({ engine: value });
      engineButton.focus();
    });
    engineMenu.append(item);
  }
  const modes = document.createElement("div");
  modes.className = "lyo-diagram-block__modes";
  modes.setAttribute("role", "group");
  modes.setAttribute("aria-label", "图表视图");
  const modeButtons = new Map<DiagramMode, HTMLButtonElement>();
  for (const [value, label] of [
    ["source", "代码"],
    ["split", "分栏"],
    ["preview", "预览"],
  ] as const) {
    const button = controlButton(document, label);
    button.addEventListener("click", () => setMode(value));
    modes.append(button);
    modeButtons.set(value, button);
  }
  const source = document.createElement("textarea");
  source.className = "lyo-diagram-block__source";
  disableTextCorrection(source);
  source.setAttribute("aria-label", "图表源码");
  const copy = copyButton(document, "复制源码", () => source.value);
  const zoomOut = controlButton(document, "−");
  zoomOut.setAttribute("aria-label", "缩小图表");
  const zoomIn = controlButton(document, "+");
  zoomIn.setAttribute("aria-label", "放大图表");
  const resetZoom = controlButton(document, "100%");
  resetZoom.setAttribute("aria-label", "复位图表视图");
  controls.append(engineButton, modes, copy.button, zoomOut, zoomIn, resetZoom);
  const preview = document.createElement("div");
  preview.className = "lyo-diagram-block__preview";
  preview.setAttribute("aria-label", "图表预览");
  const content = document.createElement("div");
  content.className = "lyo-diagram-block__content";
  const panels = document.createElement("div");
  panels.className = "lyo-diagram-block__panels";
  const error = document.createElement("p");
  error.className = "lyo-diagram-block__error";
  error.setAttribute("role", "status");
  error.hidden = true;
  panels.append(source, preview);
  content.append(panels);
  dom.append(controls, content, error);

  let node = initial;
  let mode: DiagramMode = String(node.attrs.source ?? "").trim()
    ? "preview"
    : "split";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let visible = false;
  let lastRequest: LyoEditorProps["renderDiagram"];
  let lastKey = "";
  let succeeded = false;
  let previewOnSuccess = false;
  let scale = 1;
  let panX = 0;
  let panY = 0;
  let dragging = false;
  let dragStart:
    | { x: number; y: number; panX: number; panY: number }
    | undefined;

  const applyViewport = () => {
    // 变换只作用在已渲染的 SVG 上：预览容器保留原有布局盒与 overflow，
    // 缩放平移不会把整个图表块撑出正文列。
    const target = preview.querySelector("svg");
    if (target) {
      target.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
      target.style.transformOrigin = "center center";
    }
    preview.dataset.zoom = String(scale);
  };
  const resetViewport = () => {
    scale = 1;
    panX = 0;
    panY = 0;
    applyViewport();
  };
  const adjustZoom = (delta: number) => {
    scale = Math.min(4, Math.max(0.25, Number((scale + delta).toFixed(2))));
    applyViewport();
  };
  zoomOut.addEventListener("click", () => adjustZoom(-0.25));
  zoomIn.addEventListener("click", () => adjustZoom(0.25));
  resetZoom.addEventListener("click", resetViewport);

  const closeMenu = anchoredMenu(engineButton, engineMenu, view.dom, () =>
    engineMenu.querySelector('[aria-checked="true"]'),
  );

  const resizeSource = () => {
    source.style.height = "auto";
    source.style.height = `${source.scrollHeight}px`;
  };
  const updateVisibility = () => {
    const readOnly = callbacks().readOnly;
    controls.hidden = Boolean(readOnly);
    const shown = readOnly ? "preview" : mode;
    dom.dataset.mode = shown;
    panels.dataset.mode = shown;
    source.hidden = shown === "preview";
    preview.hidden = shown === "source";
    for (const [value, button] of modeButtons)
      button.setAttribute("aria-pressed", String(value === shown));
    if (!source.hidden) resizeSource();
  };
  const setMode = (next: DiagramMode, focusSource = false) => {
    mode = next;
    previewOnSuccess = false;
    updateVisibility();
    if (focusSource && !source.hidden) source.focus();
    if (!timer) void renderNow();
  };
  const syncAttributes = () => {
    const engine = node.attrs.engine === "plantuml" ? "plantuml" : "mermaid";
    dom.dataset.engine = engine;
    engineButton.textContent = `${engine === "plantuml" ? "PlantUML" : "Mermaid"} ▾`;
    for (const item of engineMenu.querySelectorAll("button"))
      item.setAttribute("aria-checked", String(item.dataset.engine === engine));
    const value = String(node.attrs.source ?? "");
    if (source.value !== value) source.value = value;
    if (!source.hidden) resizeSource();
  };
  const showError = (message: string) => {
    error.textContent = message;
    error.hidden = !message;
    dom.toggleAttribute("data-render-error", Boolean(message));
    if (message && mode !== "split") {
      mode = "split";
      updateVisibility();
    }
  };
  const renderNow = async () => {
    timer = undefined;
    const render = callbacks().renderDiagram;
    if (!visible || !render) return;
    const engine = dom.dataset.engine === "plantuml" ? "plantuml" : "mermaid";
    const theme =
      dom.closest("[data-theme]")?.getAttribute("data-theme") === "dark"
        ? "dark"
        : "default";
    const key = JSON.stringify([engine, theme, source.value]);
    if (lastRequest === render && lastKey === key) return;
    lastRequest = render;
    lastKey = key;
    succeeded = false;
    const version = ++generation;
    if (!source.value.trim()) {
      preview.replaceChildren();
      showError("");
      return;
    }
    try {
      const result = await render({ engine, source: source.value, theme });
      if (version !== generation) return;
      if (result.error) {
        showError(
          result.errorLine
            ? `第 ${result.errorLine} 行 · ${result.error}`
            : result.error,
        );
      } else {
        preview.innerHTML = result.svg;
        succeeded = true;
        showError("");
        applyViewport();
        if (previewOnSuccess) setMode("preview");
      }
    } catch (reason) {
      if (version === generation)
        showError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const schedule = () => {
    lastKey = "";
    succeeded = false;
    generation += 1;
    clearTimeout(timer);
    timer = visible ? setTimeout(renderNow, 300) : undefined;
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
  source.addEventListener("input", () => {
    resizeSource();
    updateNode({ source: source.value });
  });
  dom.addEventListener("focusout", (event) => {
    if (
      mode === "preview" ||
      (event.relatedTarget instanceof Node && dom.contains(event.relatedTarget))
    )
      return;
    if (succeeded) setMode("preview");
    else previewOnSuccess = true;
  });
  dom.addEventListener("focusin", () => {
    previewOnSuccess = false;
  });
  preview.addEventListener("dblclick", () => {
    // 已缩放/平移时双击复位；未缩放时保留原有的「双击进入源码」入口。
    if (mode === "preview" && (scale !== 1 || panX !== 0 || panY !== 0))
      resetViewport();
    else if (view.editable) setMode("split", true);
  });
  preview.addEventListener("pointerdown", (event) => {
    if (mode !== "preview") return;
    dragging = true;
    dragStart = { x: event.clientX, y: event.clientY, panX, panY };
    preview.setPointerCapture(event.pointerId);
  });
  preview.addEventListener("pointermove", (event) => {
    if (!dragging || !dragStart) return;
    panX = dragStart.panX + event.clientX - dragStart.x;
    panY = dragStart.panY + event.clientY - dragStart.y;
    applyViewport();
  });
  const stopDragging = (event: PointerEvent) => {
    dragging = false;
    dragStart = undefined;
    if (preview.hasPointerCapture(event.pointerId))
      preview.releasePointerCapture(event.pointerId);
  };
  preview.addEventListener("pointerup", stopDragging);
  preview.addEventListener("pointercancel", stopDragging);
  dom.addEventListener("keydown", (event) => {
    if (mode !== "preview" || event.isComposing) return;
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      adjustZoom(0.25);
    } else if (event.key === "-" || event.key === "_") {
      event.preventDefault();
      adjustZoom(-0.25);
    } else if (event.key === "0") {
      event.preventDefault();
      resetViewport();
    }
  });
  applyViewport();
  source.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (
      event.key === "Tab" &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey
    ) {
      event.preventDefault();
      source.setRangeText(
        "  ",
        source.selectionStart,
        source.selectionEnd,
        "end",
      );
      resizeSource();
      updateNode({ source: source.value });
    }
  });
  dom.addEventListener("keydown", (event) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      (event.key !== "Escape" &&
        !(event.key === "Enter" && (event.metaKey || event.ctrlKey)))
    )
      return;
    const position = getPos();
    if (position === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    setMode("preview");
    view.dispatch(
      view.state.tr.setSelection(
        NodeSelection.create(view.state.doc, position),
      ),
    );
    view.focus();
  });

  const observer =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver(
          (entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) return;
            visible = true;
            observer?.disconnect();
            void renderNow();
          },
          { rootMargin: "240px" },
        )
      : undefined;
  if (observer) observer.observe(dom);
  else {
    visible = true;
    // The editor attaches the NodeView before this microtask runs.
    queueMicrotask(() => {
      if (dom.isConnected) void renderNow();
    });
  }
  const themeObserver = new MutationObserver(() => {
    if (!timer) void renderNow();
  });
  queueMicrotask(() => {
    if (!dom.isConnected) return;
    const themeRoot = dom.closest("[data-theme]") ?? document.documentElement;
    themeObserver.observe(themeRoot, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    if (
      !source.value &&
      view.editable &&
      (view.hasFocus() || document.activeElement === document.body)
    )
      source.focus();
  });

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
      event.target instanceof Node &&
      (controls.contains(event.target) ||
        event.target === source ||
        event.type === "dblclick" ||
        event.type.startsWith("pointer")),
    ignoreMutation: () => true,
    refresh() {
      updateVisibility();
      if (!timer) void renderNow();
    },
    destroy() {
      closeMenu();
      copy.destroy();
      observer?.disconnect();
      themeObserver.disconnect();
      clearTimeout(timer);
      generation += 1;
      onDestroy();
    },
  };
}

function rectValues(
  rect: Pick<DOMRect, "top" | "left" | "right" | "bottom">,
): Rect {
  return {
    top: rect.top,
    left: rect.left,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.right - rect.left,
    height: rect.bottom - rect.top,
  };
}

function selectionFirstLine(view: EditorView): Rect | null {
  const { from, to } = view.state.selection;
  try {
    const start = view.domAtPos(from);
    const end = view.domAtPos(to);
    const range = view.dom.ownerDocument.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    const first = range.getClientRects?.()[0];
    if (first) return rectValues(first);
  } catch {
    // The view may be rebuilding its DOM after a remote edit.
  }
  return safeCoords(view, from);
}

function tableRect(view: EditorView): Rect | null {
  const { selection } = view.state;
  const from =
    selection instanceof CellSelection
      ? selection.$anchorCell
      : selection.$from;
  for (let depth = from.depth; depth > 0; depth--) {
    if (from.node(depth).type.name !== "table") continue;
    const dom = view.nodeDOM(from.before(depth));
    if (dom instanceof HTMLElement) return dom.getBoundingClientRect();
  }
  return safeCoords(view, selection.from);
}

function selectedCellsRect(view: EditorView): Rect | undefined {
  if (!isInTable(view.state)) return;
  let bounds: Rect | undefined;
  const includeCell = (position: number) => {
    const cell = view.nodeDOM(position);
    if (!(cell instanceof HTMLElement)) return;
    const rect = cell.getBoundingClientRect();
    const left = Math.min(rect.left, bounds?.left ?? rect.left);
    const top = Math.min(rect.top, bounds?.top ?? rect.top);
    const right = Math.max(rect.right, bounds?.right ?? rect.right);
    const bottom = Math.max(rect.bottom, bounds?.bottom ?? rect.bottom);
    bounds = {
      left,
      top,
      right,
      bottom,
      width: right - left,
      height: bottom - top,
    };
  };
  const { selection } = view.state;
  if (selection instanceof CellSelection)
    selection.forEachCell((_cell, position) => includeCell(position));
  else includeCell(selectionCell(view.state).pos);
  return bounds;
}

export function tableColorPanelPosition(
  toolbar: Rect,
  floating: Pick<Rect, "width" | "height">,
  boundary: Rect,
  cells?: Rect,
) {
  const anchor = {
    ...rectValues(toolbar),
    left: Math.max(toolbar.left, toolbar.right - floating.width),
  };
  const above = computePosition({
    anchor,
    floating,
    boundary,
    placement: "top-start",
    fallbacks: ["bottom-start"],
  });
  // If the toolbar itself flipped beneath the table, the preferred panel
  // position can occupy the selected cell. Use the space below the toolbar.
  const overlaps = (position: { top: number; left: number }) =>
    cells &&
    position.top + floating.height > cells.top &&
    position.top < cells.bottom &&
    position.left + floating.width > cells.left &&
    position.left < cells.right;
  const position =
    above.placement === "top-start" && overlaps(above)
      ? computePosition({
          anchor,
          floating,
          boundary,
          placement: "bottom-start",
        })
      : above;
  if (!cells || !overlaps(position)) return position;

  // A table near the top may have its toolbar below it. Keep the fallback
  // aligned with the toolbar vertically and move beside the selection if it fits.
  const gap = 8;
  if (cells.right + gap + floating.width <= boundary.right - gap)
    return { ...position, left: cells.right + gap };
  if (cells.left - gap - floating.width >= boundary.left + gap)
    return { ...position, left: cells.left - gap - floating.width };
  if (cells.bottom + gap + floating.height <= boundary.bottom - gap)
    return { ...position, top: cells.bottom + gap };
  return position;
}

function selectedBlockIndex(state?: EditorState): number {
  if (!state) return 0;
  return Math.min(state.selection.$from.index(0), state.doc.childCount - 1);
}

function selectedBlockTarget(view?: EditorView | null): BlockHandleTarget {
  const topIndex = selectedBlockIndex(view?.state);
  if (!view) return { topIndex };
  const { $from } = view.state.selection;
  let itemPos: number | undefined;
  for (let depth = 1; depth <= $from.depth; depth += 2) {
    if (!isBlockList($from.node(depth))) break;
    if (depth === $from.depth && !$from.nodeAfter) break;
    itemPos = depth === $from.depth ? $from.pos : $from.before(depth + 1);
  }
  return { topIndex, itemPos };
}

function blockColorSupported(
  node: ProseMirrorNode | null | undefined,
  kind: "text" | "background",
): boolean {
  if (!node) return false;
  if (node.type.name === "table") return kind === "background";
  if (node.isAtom) return false;
  return true;
}

function blockColorActive(
  node: ProseMirrorNode | null | undefined,
  kind: "text" | "background",
  color: string,
): boolean {
  if (!node) return false;
  const values = new Set<string>();
  if (node.type.name === "callout" && kind === "background")
    return (node.attrs.tone ?? "default") === color;
  node.descendants((child) => {
    if (
      node.type.name === "table" &&
      child.type.spec.tableRole?.includes("cell")
    ) {
      values.add(child.attrs.background ?? "default");
      return false;
    }
    if (child.isText) {
      const mark = child.marks.find(
        (mark) =>
          mark.type.name === (kind === "text" ? "text_color" : "bg_color"),
      );
      values.add(mark?.attrs.color ?? "default");
    }
  });
  return values.size
    ? values.size === 1 && values.has(color)
    : color === "default";
}

const conversionOptions: ReadonlyArray<{
  type: string;
  icon: IconName;
  label: string;
  attrs?: { level: number };
}> = [
  { type: "paragraph", icon: "text", label: "文本" },
  { type: "heading", icon: "heading-1", label: "标题 1", attrs: { level: 1 } },
  { type: "heading", icon: "heading-2", label: "标题 2", attrs: { level: 2 } },
  { type: "heading", icon: "heading-3", label: "标题 3", attrs: { level: 3 } },
  { type: "bullet_list", icon: "list-bullet", label: "项目符号列表" },
  { type: "ordered_list", icon: "list-ordered", label: "编号列表" },
  { type: "task_list", icon: "task", label: "待办" },
  { type: "blockquote", icon: "quote", label: "引用" },
  { type: "code_block", icon: "code-block", label: "代码块" },
  { type: "callout", icon: "callout", label: "提示框" },
] as const;

function convertTarget(
  state: EditorState,
  { topIndex, itemPos }: BlockHandleTarget,
  { type, attrs }: (typeof conversionOptions)[number],
) {
  return itemPos === undefined
    ? convertBlockTransaction(state, topIndex, type, attrs)
    : convertBlockTransactionAtPos(state, itemPos, type, attrs);
}

function copyTargetLink(
  state: EditorState,
  { topIndex, itemPos }: BlockHandleTarget,
  docId: string,
) {
  return itemPos === undefined
    ? copyBlockLink(state, topIndex, docId)
    : copyBlockLinkAtPos(state, itemPos, docId);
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
  attachments,
  showContextMenu,
  renderDiagramSlot,
  renderDiagram,
  mobileEditorRef,
}: LyoEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const mobileUndo = useRef<(() => void) | undefined>(undefined);
  useImperativeHandle(
    mobileEditorRef,
    () => ({
      act(action) {
        const view = viewRef.current;
        if (!view) return;
        if (action === "dismiss") {
          const active = view.dom.ownerDocument.activeElement;
          if (active instanceof HTMLElement) active.blur();
          return;
        }
        if (!view.editable || view.composing || queueRef.current?.isComposing())
          return;
        if (action === "undo") {
          mobileUndo.current?.();
        } else {
          const types = {
            h2: "heading",
            task: "task_list",
            list: "bullet_list",
            code: "code_block",
          };
          const state = view.state;
          const transaction = convertBlockTransaction(
            state,
            state.selection.$from.index(0),
            types[action],
            action === "h2" ? { level: 2 } : undefined,
          );
          if (transaction?.docChanged)
            view.dispatch(transaction.scrollIntoView());
        }
        view.focus();
      },
    }),
    [],
  );
  const diagramViews = useRef(new Set<DiagramNodeView>());
  const attachmentViews = useRef(new Map<Node, FileAttachmentView>());
  const imageViews = useRef(new Map<Node, ImageView>());
  const queueRef = useRef<ImeRemoteUpdateQueue | null>(null);
  const outlined = useRef<EditorHeading[] | null>(null);
  const callbacks = useRef({
    onLocalUpdate,
    onOutlineChange,
    onQueryPages,
    attachments,
    showContextMenu,
    renderDiagramSlot,
    renderDiagram,
    readOnly,
  });
  callbacks.current = {
    onLocalUpdate,
    onOutlineChange,
    onQueryPages,
    attachments,
    showContextMenu,
    renderDiagramSlot,
    renderDiagram,
    readOnly,
  };
  const [selectionActive, setSelectionActive] = useState(false);
  const [tableActive, setTableActive] = useState(false);
  const [composing, setComposing] = useState(false);
  const codeCaretRef = useRef<HTMLSpanElement>(null);
  const [linkEditor, setLinkEditor] = useState<string | null>(null);
  const [colorPopover, setColorPopover] = useState<
    "text" | "background" | "cell" | null
  >(null);
  const [hoverHandle, setHoverHandle] = useState<
    (BlockHandleHit & BlockHandleTarget & { follow: boolean }) | null
  >(null);
  const [menuTarget, setMenuTarget] = useState<
    (BlockHandleTarget & { position: BlockHandleHit | null }) | null
  >(null);
  const menu = menuTarget !== null;
  const [submenu, setSubmenu] = useState<"convert" | "color" | null>(null);
  const [blockActive, setBlockActive] = useState(0);
  const [subActive, setSubActive] = useState(0);
  const [selecting, setSelecting] = useState(false);
  const [tableScrolled, setTableScrolled] = useState(false);
  const [renderVersion, redraw] = useState(0);
  const gutter = useRef<HTMLDivElement>(null);
  const gutterButton = useRef<HTMLButtonElement>(null);
  const blockMenu = useRef<HTMLDivElement>(null);
  const blockMenuIdRef = useRef(
    `lyo-block-menu-${Math.random().toString(36).slice(2)}`,
  );
  const submenuTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const colorTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const cellColorButton = useRef<HTMLButtonElement>(null);
  const hoveredBlock = useRef<BlockHandleTarget | null>(null);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const activeIndexRef = useRef(0);
  const menuIdRef = useRef(`lyo-menu-${Math.random().toString(36).slice(2)}`);
  const [trigger, setTrigger] = useState<MenuTrigger>();
  const results = useRef<
    { trigger: MenuTrigger; pages: PageResult[] } | undefined
  >(undefined);
  const [pages, setPages] = useState<PageResult[]>([]);
  const triggerRef = useRef<MenuTrigger | undefined>(undefined);
  const colorPopoverRef = useRef<typeof colorPopover>(null);
  const floatingRefreshRef = useRef<(() => void)[]>([]);
  const blockHandleInteractionRef = useRef({
    composing: false,
    trigger: false,
    menu: false,
  });
  const blockHandleCacheRef = useRef<{
    doc: ProseMirrorNode | null;
    offsets: number[];
  }>({ doc: null, offsets: [] });
  triggerRef.current = trigger;
  colorPopoverRef.current = colorPopover;
  blockHandleInteractionRef.current = {
    composing,
    trigger: Boolean(trigger),
    menu,
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const schema = createEditorSchema();
    const session = createLoroSession();
    if (initialSnapshot instanceof Uint8Array)
      session.doc.import(initialSnapshot);
    const queue = new ImeRemoteUpdateQueue(session.doc);
    const imeGuard = new ImeInputRuleGuard();
    queueRef.current = queue;
    setTrigger(undefined);
    setColorPopover(null);
    setMenuTarget(null);
    setSubmenu(null);
    setHoverHandle(null);
    setComposing(false);
    setSelecting(false);
    setTableScrolled(false);
    hoveredBlock.current = null;
    lastPointer.current = null;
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
            setTrigger(value);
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
        createEditorKeymap(imeGuard),
        gapCursor(),
        createHighlightPlugin(),
        createMathInlinePlugin(),
        createTextSelectionHighlight(),
        new Plugin({
          props: {
            decorations(state) {
              const { $from, $to, empty } = state.selection;
              if (!$from.depth) return null;
              if ($from.parent.type.spec.code && $from.sameParent($to)) {
                return DecorationSet.create(state.doc, [
                  Decoration.node($from.before(), $from.after(), {
                    "data-code-active": "true",
                  }),
                ]);
              }
              if (
                !empty ||
                $from.parent.type.name !== "paragraph" ||
                $from.parent.content.size
              )
                return null;
              return DecorationSet.create(state.doc, [
                Decoration.node($from.before(), $from.after(), {
                  class: "lyo-editor__placeholder",
                }),
              ]);
            },
          },
        }),
        createMarkdownInputRulesPlugin(schema, imeGuard),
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

    const runHistory = (view: EditorView, action: typeof undo) => {
      if (!view.editable || view.composing) return false;
      const before = peerVersion();
      if (!action(view.state, (tr) => view.dispatch(tr))) return false;
      if (before !== peerVersion()) {
        callbacks.current.onLocalUpdate?.(() =>
          session.doc.export({ mode: "update" }),
        );
      }
      return true;
    };

    const views = diagramViews.current;
    const fileViews = attachmentViews.current;
    const pictures = imageViews.current;
    const pendingFileInsertions = new Set<{ pos: number }>();
    async function insertFiles(
      view: EditorView,
      files: FileList,
      dropAt?: number,
    ) {
      const actions = callbacks.current.attachments;
      if (!view.editable || !actions) return;
      const anchor = { pos: dropAt ?? view.state.selection.to };
      pendingFileInsertions.add(anchor);
      const blocks: ProseMirrorNode[] = [];
      try {
        for (const file of Array.from(files)) {
          if (view.isDestroyed || !view.editable) return;
          try {
            if (file.size > MAX_ATTACHMENT_BYTES)
              throw new Error(ATTACHMENT_TOO_LARGE);
            const bytes = new Uint8Array(await readFile(file));
            if (view.isDestroyed || !view.editable) return;
            const meta = await actions.putAttachment(
              file.name,
              file.type,
              bytes,
            );
            const block = file.type.startsWith("image/")
              ? schema.nodes.image.create({
                  src: `cas:${meta.sha256}`,
                  alt: file.name,
                })
              : schema.nodes.file_attachment.create({
                  id: meta.sha256,
                  name: meta.name,
                  mime: meta.mime,
                  size: meta.size,
                });
            blocks.push(block);
          } catch (error) {
            if (!view.isDestroyed) actions.onError?.(error);
          }
        }
        if (!blocks.length || view.isDestroyed || !view.editable) return;
        const slice = new Slice(Fragment.fromArray(blocks), 0, 0);
        const tr = view.state.tr;
        if (dropAt === undefined)
          tr.replaceRange(anchor.pos, anchor.pos, slice);
        else {
          const position = dropPoint(tr.doc, anchor.pos, slice);
          if (position !== null) tr.replace(position, position, slice);
        }
        if (!tr.docChanged) throw new Error("无法在此处插入附件");
        view.dispatch(
          tr.setMeta("uiEvent", dropAt === undefined ? "paste" : "drop"),
        );
      } catch (error) {
        if (!view.isDestroyed) actions.onError?.(error);
      } finally {
        pendingFileInsertions.delete(anchor);
      }
    }
    let caretView: EditorView | null = null;
    let caretComposing = false;
    const view = new EditorView(host, {
      state,
      editable: () => !callbacks.current.readOnly,
      decorations: (state) =>
        codeCaretDecorations(caretView, state, caretComposing),
      handleKeyDown(view, event) {
        if (
          event.isComposing ||
          event.keyCode === 229 ||
          event.altKey ||
          !(event.metaKey || event.ctrlKey)
        )
          return false;
        const key = event.key.toLowerCase();
        if (key === "z") return runHistory(view, event.shiftKey ? redo : undo);
        if (key === "y" && event.ctrlKey && !event.shiftKey)
          return runHistory(view, redo);
        return false;
      },
      handleDOMEvents: {
        cut(view, event) {
          const { selection, tr } = view.state;
          if (
            !event.clipboardData ||
            !view.editable ||
            view.composing ||
            !(selection instanceof TextSelection) ||
            selection.$from.sameParent(selection.$to) ||
            selection.$from.parentOffset !== 0 ||
            selection.$to.parentOffset !== selection.$to.parent.content.size
          )
            return false;
          const { $from, $to } = selection;
          const from = $from.before();
          const to = $to.after();
          // Complete sibling blocks can be removed at their exact boundaries.
          // Keep the regular cut if the containing structure needs those blocks.
          const start = tr.doc.resolve(from);
          const end = tr.doc.resolve(to);
          if (
            !start.sameParent(end) ||
            !start.parent.canReplace(start.index(), end.index())
          )
            return false;
          const { dom, text } = view.serializeForClipboard(
            tr.doc.slice(from, to),
          );
          event.clipboardData.clearData();
          event.clipboardData.setData("text/html", dom.innerHTML);
          event.clipboardData.setData("text/plain", text);
          event.preventDefault();
          tr.delete(from, to);
          tr.setSelection(Selection.near(tr.doc.resolve(from)));
          view.dispatch(tr.scrollIntoView().setMeta("uiEvent", "cut"));
          return true;
        },
        contextmenu(view, event) {
          const show = callbacks.current.showContextMenu;
          if (
            !show ||
            !(event.target instanceof Element) ||
            event.target.closest(
              "input, textarea, button, select, [contenteditable=false]",
            )
          )
            return false;
          event.preventDefault();
          const block = event.target.closest(".ProseMirror > *");
          if (!block) return true;
          const original = view.state;
          const position = posAtCoords(view, event.clientX, event.clientY);
          if (
            position !== null &&
            (original.selection.empty ||
              position < original.selection.from ||
              position > original.selection.to)
          ) {
            view.dispatch(
              original.tr.setSelection(
                TextSelection.near(original.doc.resolve(position)),
              ),
            );
          }
          const state = view.state;
          const hasSelection = !state.selection.empty;
          const index = Array.from(view.dom.children).indexOf(block);
          if (index < 0 || index >= state.doc.childCount) return true;
          const target = blockHandleTargetAtDOM(view, event.target, index);
          const node = state.doc.child(index);
          const items: ContextMenuItem[] = clipboardMenuItems.map((item) => ({
            ...item,
            enabled:
              item.id === "selectAll" ||
              (item.id === "paste"
                ? view.editable
                : hasSelection && (item.id === "copy" || view.editable)),
          }));
          if (
            hasSelection &&
            view.editable &&
            !state.selection.$from.parent.type.spec.code
          ) {
            items.push(
              { id: "format-separator", label: "", separator: true },
              { id: "bold", label: "加粗", checked: markActive(view, "bold") },
              {
                id: "code",
                label: "行内代码",
                checked: markActive(view, "code"),
              },
              { id: "link", label: "链接", checked: markActive(view, "link") },
            );
          }
          const conversions = conversionOptions
            .slice(0, -1)
            .filter(
              (option) =>
                target.itemPos === undefined ||
                convertTarget(state, target, option),
            );
          if (node) {
            items.push({ id: "block-separator", label: "", separator: true });
            if (
              view.editable &&
              (target.itemPos === undefined
                ? conversions.some(({ type }) => type === node.type.name)
                : conversions.length > 0)
            )
              items.push({
                id: "convert",
                label: "转换为",
                submenu: conversions.map((option, i) => ({
                  id: `convert-${i}`,
                  label:
                    (
                      {
                        paragraph: "正文",
                        bullet_list: "无序列表",
                        ordered_list: "有序列表",
                      } as Record<string, string>
                    )[option.type] ?? option.label,
                })),
              });
            items.push({ id: "copy-block", label: "复制块链接" });
            if (view.editable)
              items.push({ id: "delete-block", label: "删除块" });
          }
          view.focus();
          void chooseContextMenuAction(
            show,
            items,
            { x: event.clientX, y: event.clientY },
            view.dom,
          )
            .then((id) => {
              if (!id || view.isDestroyed || view.state.doc !== state.doc)
                return;
              view.focus();
              if (clipboardMenuItems.some((item) => item.id === id)) {
                if (id === "selectAll" || id === "copy" || view.editable)
                  document.execCommand?.(id);
              } else if (id === "copy-block") {
                const link = copyTargetLink(state, target, docId);
                if (link) return navigator.clipboard?.writeText(link);
              } else if (view.editable) {
                if (id === "bold" || id === "code") toggleMark(view, id);
                else if (id === "link") {
                  if (markActive(view, "link")) linkMark(view);
                  else setLinkEditor("");
                } else {
                  const option = id.startsWith("convert-")
                    ? conversions[Number(id.slice(8))]
                    : undefined;
                  const tr = option
                    ? convertTarget(view.state, target, option)
                    : id === "delete-block"
                      ? target.itemPos === undefined
                        ? deleteBlockTransaction(view.state, index)
                        : deleteBlockTransactionAtPos(
                            view.state,
                            target.itemPos,
                          )
                      : undefined;
                  if (tr?.docChanged) view.dispatch(tr);
                }
              }
            })
            .catch(() => {});
          return true;
        },
        drop(view, event) {
          if (!event.dataTransfer?.files.length) return false;
          if (view.editable) {
            if (posAtCoords(view, event.clientX, event.clientY) !== null)
              return false;
            callbacks.current.attachments?.onError?.(
              new Error("无法在此处插入附件"),
            );
          }
          event.preventDefault();
          return true;
        },
        beforeinput(view, event) {
          const { selection } = view.state;
          if (
            event.inputType === "insertText" &&
            event.data &&
            event.cancelable &&
            !event.isComposing &&
            !view.composing &&
            view.editable &&
            selection instanceof TextSelection &&
            !selection.$from.sameParent(selection.$to)
          ) {
            event.preventDefault();
            view.dispatch(
              view.state.tr
                .deleteSelection()
                .insertText(event.data)
                .scrollIntoView(),
            );
            return true;
          }
          if (
            event.inputType !== "historyUndo" &&
            event.inputType !== "historyRedo"
          )
            return false;
          if (
            !runHistory(view, event.inputType === "historyUndo" ? undo : redo)
          )
            return false;
          event.preventDefault();
          return true;
        },
      },
      handleDrop(view, event) {
        const files = event.dataTransfer?.files;
        if (!files?.length) return false;
        event.preventDefault();
        const position = posAtCoords(view, event.clientX, event.clientY);
        if (position !== null) void insertFiles(view, files, position);
        return true;
      },
      handlePaste(view, event, slice) {
        if (!view.editable) return false;
        const clipboard = event.clipboardData;
        if (!clipboard) return false;
        if (clipboard.files?.length) {
          event.preventDefault();
          void insertFiles(view, clipboard.files);
          return true;
        }
        const plainText = clipboard.getData("text/plain");
        const html = clipboard.getData("text/html");
        const { $from, $to } = view.state.selection;
        if ($from.parent.type.spec.code && $from.sameParent($to)) {
          const parsed =
            !plainText && html
              ? normalizeClipboardPayload({ html }, schema).doc
              : undefined;
          const text = parsed
            ? parsed.textBetween(0, parsed.content.size, "\n\n")
            : plainText;
          if (!text) return true;
          view.dispatch(
            view.state.tr
              .insertText(text.replace(/\r\n?/g, "\n"))
              .setMeta("uiEvent", "paste"),
          );
          return true;
        }
        const pasted =
          slice.content.firstChild?.isBlock &&
          /\sdata-pm-slice=["']\d+ \d+/.test(html)
            ? closeCodeEdges(slice)
            : normalizeClipboardPayload(
                {
                  html,
                  text: plainText,
                },
                schema,
              ).slice;
        const tr = view.state.tr.replaceSelection(pasted);
        if (pasted.openEnd === 0 && pasted.content.lastChild?.isTextblock) {
          // The insertion boundary can precede an existing paragraph. In that
          // case keep the caret at the end of the last pasted textblock.
          let end: number | undefined;
          tr.mapping.maps.at(-1)?.forEach((_from, _to, _start, insertedEnd) => {
            end ??= insertedEnd;
          });
          if (end !== undefined) {
            let edge = tr.doc.resolve(end);
            while (edge.depth && edge.parentOffset === 0)
              edge = tr.doc.resolve(edge.before());
            tr.setSelection(Selection.near(edge, -1));
          }
        }
        view.dispatch(
          tr
            .scrollIntoView()
            .setMeta("paste", true)
            .setMeta("uiEvent", "paste"),
        );
        return true;
      },
      nodeViews: {
        callout: createCalloutView,
        image(node, view, getPos) {
          const picture = imageView(
            node,
            view,
            getPos,
            () => callbacks.current.attachments,
            () => pictures.delete(picture.dom),
          );
          pictures.set(picture.dom, picture);
          return picture;
        },
        file_attachment(node, view, getPos) {
          const attachment = fileAttachmentView(
            node,
            view,
            getPos,
            () => callbacks.current.attachments,
            () => fileViews.delete(attachment.dom),
          );
          fileViews.set(attachment.dom, attachment);
          return attachment;
        },
        task_item: taskItemView,
        toggle: toggleView,
        code_block: codeBlockView,
        math_block: mathBlockView,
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
      dispatchTransaction(proposed) {
        const transaction = protectCompositionContainers(view, proposed);
        if (!transaction) {
          // ProseMirror has marked the mutated DOM dirty. Re-render it from the
          // last valid state before the transaction can reach Loro.
          view.updateState(view.state);
          return;
        }
        const meta = transaction.getMeta(loroSyncPluginKey);
        const sync =
          meta?.type === "update-state" || meta?.type === "non-local-updates";
        if (callbacks.current.readOnly && transaction.docChanged && !sync)
          return;
        if (transaction.docChanged) {
          // Hydration and imports keep the original Loro data and undo history.
          // Only project the plain code text into the editable document.
          const mapping =
            meta?.type === "update-state"
              ? meta.state.mapping
              : sync
                ? loroSyncPluginKey.getState(view.state)?.mapping
                : undefined;
          if (mapping) projectCodeBlockMarks(transaction, mapping);
          else stripCodeBlockMarks(transaction);
        }
        const before =
          transaction.docChanged && !sync ? peerVersion() : undefined;
        const previous = view.state;
        if (
          transaction.docChanged &&
          !sync &&
          session.doc.getMap(ROOT_DOC_KEY).size === 0
        ) {
          // The binding commits root creation as sys:init. Seed the blank
          // state separately so this edit is recorded as ordinary history.
          const mapping = loroSyncPluginKey.getState(previous)?.mapping;
          if (mapping)
            updateLoroToPmState(session.doc as LoroDocType, mapping, previous);
        }
        const { state: next, transactions } =
          previous.applyTransaction(transaction);
        for (const applied of transactions)
          for (const anchor of pendingFileInsertions)
            anchor.pos = applied.mapping.map(anchor.pos);
        view.updateState(next);
        setSelectionActive(!next.selection.empty);
        setTableActive(isInTable(next));
        if (
          next.doc !== previous.doc ||
          !next.selection.eq(previous.selection)
        ) {
          if (transaction.docChanged) {
            clearTimeout(submenuTimer.current);
            setMenuTarget(null);
            setSubmenu(null);
            setBlockActive(0);
            setSubActive(0);
            setHoverHandle(null);
            hoveredBlock.current = null;
          }
          setTableScrolled(false);
          redraw((version) => version + 1);
        }
        if (transaction.docChanged) {
          const outline = outlineOf(next.doc);
          // Positions shift on every keystroke; only a changed heading list
          // is worth re-rendering the workspace outline panel for.
          if (!outlined.current || !sameOutline(outlined.current, outline)) {
            outlined.current = outline;
            callbacks.current.onOutlineChange?.(outline);
          }
          if (!sync && before !== peerVersion())
            callbacks.current.onLocalUpdate?.(() =>
              session.doc.export({ mode: "update" }),
            );
        }
        const toggleAt: unknown = transaction.getMeta("focusToggleAt");
        if (typeof toggleAt === "number") focusToggleSummary(view, toggleAt);
        const chooseAt: unknown = transaction.getMeta("chooseAttachmentAt");
        if (typeof chooseAt === "number") {
          const dom = view.nodeDOM(chooseAt);
          if (dom) fileViews.get(dom)?.chooseFile();
        }
        const chooseImageAt: unknown = transaction.getMeta("chooseImageAt");
        if (typeof chooseImageAt === "number") {
          const dom = view.nodeDOM(chooseImageAt);
          if (dom) pictures.get(dom)?.chooseFile();
        }
      },
    });
    caretView = view;
    viewRef.current = view;
    mobileUndo.current = () => {
      runHistory(view, undo);
    };
    if (!(initialSnapshot instanceof Uint8Array)) {
      outlined.current = outlineOf(view.state.doc);
      callbacks.current.onOutlineChange?.(outlined.current);
    }
    setTableActive(isInTable(view.state));
    const refreshCodeCaret = () => {
      const active = hasCodeCaret(view, caretComposing);
      const decorated = Boolean(view.dom.querySelector("[data-caret-overlay]"));
      if (active === decorated) return;
      view.updateState(view.state);
      redraw((version) => version + 1);
    };
    let compositionEnd: ReturnType<typeof setTimeout>;
    const onCompositionStart = () => {
      clearTimeout(compositionEnd);
      caretComposing = true;
      // Restore native painting before ProseMirror starts tracking the marked text.
      refreshCodeCaret();
      if (codeCaretRef.current)
        codeCaretRef.current.style.visibility = "hidden";
      setComposing(true);
      queue.compositionStart();
    };
    const onCompositionEnd = () => {
      // Allow ProseMirror to read the composed text and run the input rule first.
      compositionEnd = setTimeout(
        () => {
          if (!view.composing) {
            queue.compositionEnd();
            caretComposing = false;
            refreshCodeCaret();
            setComposing(false);
          }
        },
        isAndroidEditor(view) ? androidCompositionSettleMs : 0,
      );
    };
    const startSelection = (event: MouseEvent) => {
      if (
        event.button === 0 &&
        event.target instanceof Node &&
        view.dom.contains(event.target)
      )
        setSelecting(true);
    };
    const endSelection = () => {
      setSelecting(false);
      redraw((version) => version + 1);
    };
    host.addEventListener("mousedown", startSelection);
    window.addEventListener("mouseup", endSelection);
    window.addEventListener("blur", endSelection);
    host.addEventListener("compositionstart", onCompositionStart, true);
    host.addEventListener("compositionend", onCompositionEnd);
    view.dom.addEventListener("focus", refreshCodeCaret);
    view.dom.addEventListener("blur", refreshCodeCaret);
    window.addEventListener("focus", refreshCodeCaret);
    window.addEventListener("blur", refreshCodeCaret);
    return () => {
      clearTimeout(compositionEnd);
      clearTimeout(colorTimer.current);
      host.removeEventListener("mousedown", startSelection);
      window.removeEventListener("mouseup", endSelection);
      window.removeEventListener("blur", endSelection);
      host.removeEventListener("compositionstart", onCompositionStart, true);
      host.removeEventListener("compositionend", onCompositionEnd);
      view.dom.removeEventListener("focus", refreshCodeCaret);
      view.dom.removeEventListener("blur", refreshCodeCaret);
      window.removeEventListener("focus", refreshCodeCaret);
      window.removeEventListener("blur", refreshCodeCaret);
      loroSyncPluginKey.getState(view.state)?.docSubscription?.();
      view.destroy();
      viewRef.current = null;
      mobileUndo.current = undefined;
      queueRef.current = null;
    };
  }, [docId, initialSnapshot]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The incoming update also applies when the local session is replaced.
  useEffect(() => {
    if (remoteUpdate) queueRef.current?.receive(remoteUpdate);
  }, [docId, initialSnapshot, remoteUpdate]);

  useEffect(() => {
    const view = viewRef.current;
    view?.setProps({ editable: () => !readOnly });
    if (!readOnly && hasCodeCaret(view, false))
      redraw((version) => version + 1);
    hostRef.current
      ?.querySelectorAll<HTMLInputElement>(".lyo-toggle__summary")
      .forEach((summary) => {
        summary.readOnly = readOnly;
      });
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: The metadata and editability of existing cards use the current adapter.
  useEffect(() => {
    for (const attachment of attachmentViews.current.values())
      attachment.refresh();
    for (const picture of imageViews.current.values()) picture.refresh();
  }, [readOnly, attachments]);

  useEffect(() => {
    const current = trigger;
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
    if (
      !trigger ||
      readOnly ||
      !(trigger.kind === "slash"
        ? visibleSlashMenu(trigger.query).length
        : pages.length)
    ) {
      dom.removeAttribute("aria-activedescendant");
      dom.removeAttribute("aria-controls");
      return;
    }
    dom.setAttribute("aria-controls", menuIdRef.current);
    dom.setAttribute(
      "aria-activedescendant",
      `${menuIdRef.current}-item-${activeIndex}`,
    );
  }, [activeIndex, pages.length, readOnly, trigger]);

  const hoverSlashItem = (index: number) => {
    activeIndexRef.current = index;
    setActiveIndex(index);
  };
  const runSlash = (label: string) => {
    const view = viewRef.current;
    if (!view?.editable || editorMenuTrigger(view.state)?.kind !== "slash")
      return;
    view.focus();
    executeSlashCommand(view.state, (tr) => view.dispatch(tr), label);
  };

  const currentView = viewRef.current;
  const caretHead =
    !readOnly && hasCodeCaret(currentView, composing)
      ? currentView?.state.selection.head
      : undefined;
  const caretDoc = currentView?.state.doc;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Document updates remeasure and restart the caret even when the selection position is unchanged.
  useLayoutEffect(() => {
    const caret = codeCaretRef.current;
    if (caret && currentView && caretHead !== undefined)
      return watchCodeCaretPosition(currentView, caret, caretHead);
  }, [currentView, caretHead, caretDoc, widthMode]);
  const shouldShowPill = Boolean(
    currentView &&
      selectionActive &&
      !readOnly &&
      !composing &&
      !selecting &&
      !trigger &&
      !tableActive &&
      !currentView.state.selection.empty &&
      !(currentView.state.selection instanceof NodeSelection) &&
      currentView.state.selection.$from.sameParent(
        currentView.state.selection.$to,
      ) &&
      !currentView.state.selection.$from.parent.type.spec.code &&
      currentView.state.selection.$from.parent.type.name !== "diagram" &&
      currentView.state.selection.$from.parent.type.name !== "math_block",
  );
  const showTableBar = Boolean(
    tableActive &&
      !tableScrolled &&
      !readOnly &&
      !composing &&
      !trigger &&
      currentView &&
      (currentView.state.selection.empty ||
        currentView.state.selection instanceof CellSelection),
  );
  const selectionTarget = selectedBlockTarget(currentView);
  const handlePosition = menuTarget
    ? menuTarget.position
    : (hoverHandle ??
      (currentView &&
        (selectionTarget.itemPos === undefined
          ? blockHandlePosition(currentView, currentView.state.selection.from)
          : listItemHandlePosition(currentView, selectionTarget.itemPos))));
  const handleVisible = Boolean(
    handlePosition && (menu || (!composing && !trigger && !shouldShowPill)),
  );
  const handleTop = handlePosition?.top;
  const handleLeft = handlePosition?.left;
  const previousHandle = useRef<{
    element: HTMLDivElement;
    top: number;
    left: number;
  } | null>(null);
  useLayoutEffect(() => {
    const element = gutter.current;
    if (
      readOnly ||
      !element ||
      handleTop === undefined ||
      handleLeft === undefined
    )
      return;
    const win = element.ownerDocument.defaultView;
    if (!win) return;
    const previous = previousHandle.current;
    if (previous?.element === element) {
      const shellHeight =
        element.parentElement?.getBoundingClientRect().height ?? 0;
      const distance = Math.hypot(
        handleTop - previous.top,
        handleLeft - previous.left,
      );
      if (distance > Math.min(shellHeight, win.innerHeight) / 2)
        element.dataset.jump = "true";
    }
    previousHandle.current = { element, top: handleTop, left: handleLeft };
    if (element.dataset.ready === "true" && element.dataset.jump !== "true")
      return;
    // Commit the instant position before restoring transitions.
    element.getBoundingClientRect();
    const frame = win.requestAnimationFrame(() => {
      delete element.dataset.jump;
      element.dataset.ready = "true";
    });
    return () => win.cancelAnimationFrame(frame);
  }, [handleTop, handleLeft, readOnly]);
  const pillView = currentView;
  const tableView = currentView;
  const cellColor = showTableBar ? tableBackground(tableView) : undefined;
  const closeColorPopover = () => {
    clearTimeout(colorTimer.current);
    setColorPopover(null);
  };
  const scheduleCellColor = (open: boolean, pointerType: string) => {
    if (pointerType === "touch") return;
    clearTimeout(colorTimer.current);
    colorTimer.current = setTimeout(
      () => {
        setColorPopover((current) =>
          open ? "cell" : current === "cell" ? null : current,
        );
      },
      open ? 150 : 200,
    );
  };

  useEffect(() => {
    if (showTableBar) return;
    clearTimeout(colorTimer.current);
    setColorPopover((current) => (current === "cell" ? null : current));
  }, [showTableBar]);
  const blockTarget = menuTarget ?? selectionTarget;
  const { topIndex: blockIndex, itemPos } = blockTarget;
  const listItem =
    itemPos === undefined || !currentView
      ? null
      : listItemAt(currentView.state, itemPos);
  const blockNode =
    itemPos === undefined
      ? currentView?.state.doc.maybeChild(blockIndex)
      : listItem?.node;
  const handleTarget = hoverHandle ?? selectionTarget;
  const toggleHandle =
    handleTarget.itemPos === undefined &&
    currentView?.state.doc.maybeChild(handleTarget.topIndex)?.type.name ===
      "toggle";
  const menuConversions =
    !menu || itemPos === undefined
      ? conversionOptions
      : conversionOptions.filter(
          (option) =>
            currentView &&
            convertTarget(currentView.state, blockTarget, option),
        );
  const convertible = Boolean(
    blockNode &&
      (listItem
        ? menuConversions.length
        : conversionOptions.some(
            (option) => option.type === blockNode.type.name,
          )),
  );
  const swatchKinds = convertible
    ? (["text", "background"] as const)
    : (["background"] as const);
  const blockDom = () => {
    const view = viewRef.current;
    if (
      !view ||
      !menuTarget ||
      menuTarget.topIndex >= view.state.doc.childCount
    )
      return null;
    let pos = 0;
    for (
      let index = 0;
      menuTarget.itemPos === undefined && index < menuTarget.topIndex;
      index++
    )
      pos += view.state.doc.child(index).nodeSize;
    const node = view.nodeDOM(menuTarget.itemPos ?? pos);
    return node instanceof HTMLElement ? node : null;
  };

  const closeBlockMenu = useCallback(() => {
    clearTimeout(submenuTimer.current);
    setMenuTarget(null);
    setSubmenu(null);
    setBlockActive(0);
    setSubActive(0);
  }, []);
  const selectSubmenu = (next: "convert" | "color" | null) => {
    clearTimeout(submenuTimer.current);
    setSubmenu(next);
    setSubActive(0);
  };

  // Selection and document updates can change anchors without changing which
  // menus are mounted. Keep listeners stable and only schedule a new measure
  // for those updates.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Listener lifetime is keyed to mounted overlay modes. Mutable editor refs provide current anchors and callbacks.
  useLayoutEffect(() => {
    const view = viewRef.current;
    const shell = hostRef.current?.parentElement;
    if (!view || !shell) return;
    const stop: Array<(() => void) & { refresh?: () => void }> = [];
    const fit = (
      selector: string,
      anchor: () => Rect | null,
      placement: Placement,
      fallback: Placement,
      onOutside?: () => void,
      offset?: number,
    ) => {
      const overlay = shell.querySelector<HTMLElement>(selector);
      if (overlay)
        stop.push(
          watchFloating(
            overlay,
            view.dom,
            anchor,
            placement,
            [fallback],
            onOutside,
            offset,
          ),
        );
    };
    fit(".lyo-pill", () => selectionFirstLine(view), "top", "bottom");
    fit(
      ".lyo-table-bar",
      () => tableRect(view),
      "top-start",
      "bottom-start",
      () => setTableScrolled(true),
    );
    fit(
      ".lyo-slash",
      () => {
        const current = triggerRef.current;
        return current ? safeCoords(view, current.to) : null;
      },
      "bottom-start",
      "top-start",
    );
    fit(
      ".lyo-editor__block-menu",
      () => {
        const block = blockDom()?.getBoundingClientRect();
        const gutter = gutterButton.current?.getBoundingClientRect();
        // Keep the trigger aligned with the block while the document scrolls.
        return block && gutter
          ? {
              ...rectValues(block),
              left: gutter.left,
              right: gutter.right,
              width: gutter.width,
            }
          : (block ?? null);
      },
      "right-start",
      "left-start",
      closeBlockMenu,
    );
    fit(
      ".lyo-editor__block-submenu",
      () =>
        shell
          .querySelector('[role="menuitem"][aria-expanded="true"]')
          ?.getBoundingClientRect() ?? null,
      "right-start",
      "left-start",
      () => selectSubmenu(null),
      0,
    );
    if (colorPopoverRef.current === "cell") {
      const bar = shell.querySelector<HTMLElement>(".lyo-table-bar");
      const panel = bar?.querySelector<HTMLElement>(".lyo-color-popover");
      if (bar && panel) {
        const win = panel.ownerDocument.defaultView ?? window;
        let frame = 0;
        const position = () => {
          panel.style.visibility = bar.style.visibility;
          if (bar.style.visibility !== "visible") return;
          const result = tableColorPanelPosition(
            bar.getBoundingClientRect(),
            panel.getBoundingClientRect(),
            visibleBoundary(view.dom),
            selectedCellsRect(view),
          );
          panel.style.left = `${result.left}px`;
          panel.style.top = `${result.top}px`;
          panel.dataset.placement = result.placement;
        };
        const schedule = () => {
          if (!frame)
            frame = win.requestAnimationFrame(() => {
              frame = 0;
              position();
            });
        };
        position();
        win.addEventListener("scroll", schedule, true);
        win.addEventListener("resize", schedule);
        stop.push(() => {
          win.removeEventListener("scroll", schedule, true);
          win.removeEventListener("resize", schedule);
          win.cancelAnimationFrame(frame);
        });
      }
    } else if (colorPopoverRef.current) {
      fit(
        ".lyo-pill .lyo-color-popover",
        () => {
          const toolbar = shell.querySelector<HTMLElement>(".lyo-pill");
          return toolbar?.style.visibility === "visible"
            ? toolbar.getBoundingClientRect()
            : null;
        },
        "bottom-start",
        "top-start",
      );
    }
    floatingRefreshRef.current = stop
      .map((subscription) => subscription.refresh)
      .filter((refresh): refresh is () => void => Boolean(refresh));
    return () => {
      floatingRefreshRef.current = [];
      for (const unsubscribe of stop) unsubscribe();
    };
  }, [
    Boolean(trigger),
    shouldShowPill,
    showTableBar,
    menu,
    submenu,
    colorPopover,
    menuTarget?.topIndex,
    menuTarget?.itemPos,
    readOnly,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: renderVersion is the explicit refresh signal for stable floating subscriptions.
  useLayoutEffect(() => {
    for (const refresh of floatingRefreshRef.current) refresh();
  }, [renderVersion]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: renderVersion is the explicit document-change signal for refreshing the block offset cache.
  useLayoutEffect(() => {
    const doc = viewRef.current?.state.doc;
    const cache = blockHandleCacheRef.current;
    if (!doc || doc === cache.doc) return;
    cache.doc = doc;
    cache.offsets = [];
    doc.forEach((_node, offset) => {
      cache.offsets.push(offset);
    });
  }, [renderVersion]);

  useLayoutEffect(() => {
    if (trigger)
      document
        .getElementById(`${menuIdRef.current}-item-${activeIndex}`)
        ?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, trigger]);

  useEffect(() => {
    if (!menu && !colorPopover && !showTableBar) return;
    const shell = hostRef.current?.parentElement;
    if (!shell) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (menu && !event.target.closest(".lyo-editor__block-menu, .lyo-gutter"))
        closeBlockMenu();
      if (
        !shell.contains(event.target) ||
        (showTableBar && !event.target.closest(".lyo-table-bar"))
      ) {
        clearTimeout(colorTimer.current);
        setColorPopover(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      clearTimeout(colorTimer.current);
      setColorPopover(null);
      if (
        colorPopover === "cell" &&
        document.activeElement?.closest(".lyo-table-bar .lyo-color-popover")
      )
        cellColorButton.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menu, colorPopover, closeBlockMenu, showTableBar]);

  const handleMenuKeys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" || event.key === "ArrowLeft") {
      if (submenu) {
        selectSubmenu(null);
        blockMenu.current?.focus();
      } else if (event.key === "Escape") {
        closeBlockMenu();
        gutterButton.current?.focus();
      } else return;
    } else if (
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      event.key === "Home" ||
      event.key === "End"
    ) {
      const active = submenu ? subActive : blockActive;
      const selector = submenu
        ? ".lyo-editor__block-submenu button:not(:disabled)"
        : ".lyo-editor__block-row:not(:disabled)";
      const items =
        blockMenu.current?.querySelectorAll<HTMLButtonElement>(selector);
      if (!items?.length) return;
      const current = Array.from(items).findIndex(
        (item) => Number(item.dataset.index) === active,
      );
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const index =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? items.length - 1
            : current < 0
              ? delta > 0
                ? 0
                : items.length - 1
              : (current + delta + items.length) % items.length;
      const next = Number(items[index]?.dataset.index);
      if (submenu) setSubActive(next);
      else setBlockActive(next);
      items[index]?.scrollIntoView?.({ block: "nearest" });
    } else if (event.key === "Enter" || event.key === "ArrowRight") {
      if (event.key === "ArrowRight" && submenu) return;
      const active = submenu ? subActive : blockActive;
      const selector = submenu
        ? ".lyo-editor__block-submenu button"
        : ".lyo-editor__block-row";
      const item = blockMenu.current?.querySelector<HTMLButtonElement>(
        `${selector}[data-index="${active}"]`,
      );
      if (event.key === "ArrowRight" && !item?.dataset.submenu) return;
      item?.click();
    } else return;
    event.stopPropagation();
    event.preventDefault();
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
  const runBlockAction = (
    action: (
      state: EditorState,
    ) => import("prosemirror-state").Transaction | null,
  ) => {
    const view = viewRef.current;
    if (!view || readOnly) return;
    const transaction = action(view.state);
    if (transaction) view.dispatch(transaction);
    view.focus();
    closeBlockMenu();
  };
  const runBlockColor = (
    color: (typeof semanticColors)[number],
    background = false,
  ) => {
    const view = viewRef.current;
    if (!view || readOnly) return;
    const transaction =
      itemPos === undefined
        ? setBlockSemanticColorTransaction(
            view.state,
            blockIndex,
            color,
            background,
          )
        : setBlockSemanticColorTransactionAtPos(
            view.state,
            itemPos,
            color,
            background,
          );
    if (transaction) view.dispatch(transaction);
    view.focus();
    closeBlockMenu();
  };
  const insertGutterBlock = (before = false) => {
    const view = viewRef.current;
    if (!view || readOnly) return;
    const target =
      menuTarget ?? hoveredBlock.current ?? selectedBlockTarget(view);
    if (target.itemPos !== undefined) {
      const tr = insertBlockTransactionAtPos(
        view.state,
        target.itemPos,
        before,
      );
      if (tr) view.dispatch(tr.insertText("/"));
      view.focus();
      return;
    }
    const index = target.topIndex;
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
  const colorPanel = (
    label: string,
    kind: ColorKind,
    isChecked: (color: Color) => boolean,
    apply: (color: Color) => void,
  ) => (
    <div
      className="lyo-popover lyo-color-popover"
      role="dialog"
      aria-label={label}
      onPointerEnter={
        colorPopover === "cell"
          ? () => clearTimeout(colorTimer.current)
          : undefined
      }
      onPointerLeave={
        colorPopover === "cell"
          ? (event) => scheduleCellColor(false, event.pointerType)
          : undefined
      }
    >
      <div
        className="lyo-editor__color-grid"
        role="radiogroup"
        aria-label={label}
      >
        {semanticColors.map((color) => (
          <ColorSwatch
            key={color}
            color={color}
            kind={kind}
            checked={isChecked(color)}
            onClick={() => {
              apply(color);
              if (colorPopover === "cell") closeColorPopover();
            }}
          />
        ))}
      </div>
    </div>
  );
  const blockRows: {
    label: string;
    icon: IconName;
    action: () => void;
    submenu?: "convert" | "color";
    separator?: boolean;
    disabled?: boolean;
  }[] = [
    ...(convertible
      ? [
          {
            label: "转换为",
            icon: "convert" as const,
            submenu: "convert" as const,
            action: () =>
              selectSubmenu(submenu === "convert" ? null : "convert"),
          },
        ]
      : []),
    {
      label: "颜色",
      icon: "palette",
      submenu: "color",
      action: () => selectSubmenu(submenu === "color" ? null : "color"),
    },
    {
      label: "复制块链接",
      icon: "link",
      separator: true,
      action: () => {
        const link =
          currentView && copyTargetLink(currentView.state, blockTarget, docId);
        if (link) void navigator.clipboard?.writeText(link).catch(() => {});
        closeBlockMenu();
      },
    },
    {
      label: "创建副本",
      icon: "duplicate",
      action: () =>
        runBlockAction((state) =>
          itemPos === undefined
            ? duplicateBlockTransaction(state, blockIndex)
            : duplicateBlockTransactionAtPos(state, itemPos),
        ),
    },
    {
      label: "上移",
      icon: "arrow-up",
      disabled: listItem ? listItem.index === 0 : blockIndex === 0,
      action: () =>
        runBlockAction((state) =>
          itemPos === undefined
            ? moveBlockTransaction(state, blockIndex, blockIndex - 1)
            : moveBlockTransactionAtPos(state, itemPos, -1),
        ),
    },
    {
      label: "下移",
      icon: "arrow-down",
      disabled: listItem
        ? listItem.index === listItem.parent.childCount - 1
        : !currentView || blockIndex === currentView.state.doc.childCount - 1,
      action: () =>
        runBlockAction((state) =>
          itemPos === undefined
            ? moveBlockTransaction(state, blockIndex, blockIndex + 1)
            : moveBlockTransactionAtPos(state, itemPos, 1),
        ),
    },
    {
      label: "删除",
      icon: "trash",
      separator: true,
      action: () =>
        runBlockAction((state) =>
          itemPos === undefined
            ? deleteBlockTransaction(state, blockIndex)
            : deleteBlockTransactionAtPos(state, itemPos),
        ),
    },
  ];
  useLayoutEffect(() => {
    if (menu) blockMenu.current?.focus({ preventScroll: true });
  }, [menu]);

  const selectToggleBlock = (index: number) => {
    const view = viewRef.current;
    if (view?.state.doc.maybeChild(index)?.type.name !== "toggle") return;
    let pos = 0;
    for (let i = 0; i < index; i++) pos += view.state.doc.child(i).nodeSize;
    const selection = NodeSelection.create(view.state.doc, pos);
    if (!selection.eq(view.state.selection))
      view.dispatch(view.state.tr.setSelection(selection));
    return { view, selection };
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: Follow the current editor session when its view is replaced.
  useEffect(() => {
    const view = viewRef.current;
    const editor = hostRef.current;
    const shell = editor?.parentElement;
    if (!view || !editor || !shell || readOnly) return;
    const document = editor.ownerDocument;
    const win = document.defaultView;
    if (!win) return;
    const cache = blockHandleCacheRef.current;
    if (cache.doc !== view.state.doc) {
      cache.doc = view.state.doc;
      cache.offsets = [];
      view.state.doc.forEach((_node, offset) => {
        cache.offsets.push(offset);
      });
    }
    let frame = 0;
    let leaveTimer: ReturnType<typeof setTimeout> | undefined;
    const leave = () => {
      if (hoveredBlock.current === null || leaveTimer !== undefined) return;
      leaveTimer = setTimeout(() => {
        leaveTimer = undefined;
        hoveredBlock.current = null;
        setHoverHandle(null);
      }, blockHandleLeaveDelay);
    };
    const update = (clientX: number, clientY: number, follow: boolean) => {
      if (
        blockHandleInteractionRef.current.composing ||
        blockHandleInteractionRef.current.trigger ||
        blockHandleInteractionRef.current.menu
      ) {
        leave();
        return;
      }
      const editorRect = editor.getBoundingClientRect();
      const shellRect = shell.getBoundingClientRect();
      const boundary = visibleBoundary(editor);
      if (
        clientX < Math.max(blockHandleLeft(editorRect), boundary.left) ||
        clientX > Math.min(editorRect.right, boundary.right) ||
        clientY < Math.max(shellRect.top, boundary.top) ||
        clientY >= Math.min(shellRect.bottom, boundary.bottom)
      ) {
        leave();
        return;
      }
      clearTimeout(leaveTimer);
      leaveTimer = undefined;

      const { doc } = view.state;
      const cache = blockHandleCacheRef.current;
      if (doc !== cache.doc) return;
      const target = blockHandleTargetAtY(
        view,
        cache.offsets,
        editorRect,
        clientY,
      );
      const offset = target && cache.offsets[target.topIndex];
      const block = offset === null ? null : view.nodeDOM(offset);
      if (!target || offset === null || !(block instanceof Element)) {
        leave();
        return;
      }
      const item =
        target.itemPos === undefined
          ? null
          : listItemHandlePosition(view, target.itemPos);
      if (!item) target.itemPos = undefined;
      const hit =
        item ??
        hoveredBlockHandlePosition(view, offset, block, {
          left: clientX,
          top: clientY,
        });
      hoveredBlock.current = target;
      setHoverHandle((previous) =>
        previous?.pos === hit.pos &&
        previous.top === hit.top &&
        previous.left === hit.left &&
        previous.height === hit.height &&
        previous.topIndex === target.topIndex &&
        previous.itemPos === target.itemPos &&
        previous.follow === follow
          ? previous
          : { ...hit, ...target, follow },
      );
    };
    const move = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      lastPointer.current = { x: event.clientX, y: event.clientY };
      if (
        event.target instanceof Node &&
        gutter.current?.contains(event.target)
      ) {
        clearTimeout(leaveTimer);
        leaveTimer = undefined;
        return;
      }
      update(event.clientX, event.clientY, false);
    };
    const schedule = () => {
      if (!lastPointer.current || frame) return;
      frame = win.requestAnimationFrame(() => {
        frame = 0;
        const pointer = lastPointer.current;
        if (pointer) update(pointer.x, pointer.y, true);
      });
    };
    const exit = () => {
      lastPointer.current = null;
      leave();
    };
    document.addEventListener("pointermove", move, true);
    document.documentElement.addEventListener("pointerleave", exit);
    win.addEventListener("blur", exit);
    win.addEventListener("scroll", schedule, true);
    win.addEventListener("resize", schedule);
    return () => {
      clearTimeout(leaveTimer);
      win.cancelAnimationFrame(frame);
      document.removeEventListener("pointermove", move, true);
      document.documentElement.removeEventListener("pointerleave", exit);
      win.removeEventListener("blur", exit);
      win.removeEventListener("scroll", schedule, true);
      win.removeEventListener("resize", schedule);
    };
  }, [docId, initialSnapshot, readOnly]);

  return (
    <div className="lyo-editor__shell">
      {caretHead !== undefined && (
        <span
          aria-hidden="true"
          className="lyo-editor__code-caret"
          ref={codeCaretRef}
        />
      )}
      {shouldShowPill && pillView && (
        <div
          className="lyo-editor__toolbar lyo-pill"
          role="toolbar"
          aria-label="文本格式"
        >
          {(["bold", "italic", "underline", "strike", "code"] as const).map(
            (mark) => {
              const label = {
                bold: "粗体",
                italic: "斜体",
                underline: "下划线",
                strike: "删除线",
                code: "行内代码",
              }[mark];
              return (
                <button
                  key={mark}
                  type="button"
                  aria-label={label}
                  data-tooltip={label}
                  aria-pressed={markActive(pillView, mark)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => toggleMark(pillView, mark)}
                >
                  <Icon name={mark} />
                </button>
              );
            },
          )}
          <button
            type="button"
            aria-label="链接"
            data-tooltip="链接"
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
            data-tooltip="文字颜色"
            aria-haspopup="dialog"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() =>
              setColorPopover(colorPopover === "text" ? null : "text")
            }
          >
            <Icon name="text-color" />
          </button>
          {colorPopover === "text" &&
            colorPanel(
              "文字颜色",
              "text",
              (color) => semanticMarkActive(pillView, "text_color", color),
              (color) => toggleMark(pillView, "text_color", { color }),
            )}
          <button
            type="button"
            aria-label="背景颜色"
            data-tooltip="背景颜色"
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
          {colorPopover === "background" &&
            colorPanel(
              "背景颜色",
              "background",
              (color) => semanticMarkActive(pillView, "bg_color", color),
              (color) => toggleMark(pillView, "bg_color", { color }),
            )}
        </div>
      )}
      {showTableBar && (
        <div
          className="lyo-editor__toolbar lyo-editor__table-toolbar lyo-table-bar"
          role="toolbar"
          aria-label="表格操作"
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
            ref={cellColorButton}
            type="button"
            className="lyo-table-color-button"
            aria-label="单元格背景色"
            data-tooltip="单元格背景色"
            data-color={cellColor ?? "mixed"}
            aria-haspopup="dialog"
            aria-expanded={colorPopover === "cell"}
            onMouseDown={(event) => event.preventDefault()}
            onPointerEnter={(event) =>
              scheduleCellColor(true, event.pointerType)
            }
            onPointerLeave={(event) =>
              scheduleCellColor(false, event.pointerType)
            }
            onClick={() => {
              clearTimeout(colorTimer.current);
              setColorPopover((current) =>
                current === "cell" ? null : "cell",
              );
            }}
          >
            <Icon name="paint-bucket" />
          </button>
          {colorPopover === "cell" &&
            colorPanel(
              "单元格背景色",
              "background",
              (color) => cellColor === color,
              (color) =>
                runTableCommand((state, dispatch) =>
                  setCellBackground(state, dispatch, color),
                ),
            )}
        </div>
      )}
      {trigger && !readOnly && (
        <div
          className="lyo-editor__menu lyo-slash"
          id={menuIdRef.current}
          role="menu"
          aria-label={trigger.kind === "slash" ? "插入块" : "页面引用"}
        >
          {trigger.kind === "slash"
            ? (() => {
                const items = visibleSlashMenu(trigger.query);
                const itemIndex = new Map(
                  items.map((item, index) => [item, index]),
                );
                if (!items.length)
                  return (
                    <div className="lyo-slash__empty" role="status">
                      没有匹配的块
                    </div>
                  );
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
                          const index = itemIndex.get(item) ?? 0;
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
                              onPointerEnter={() => hoverSlashItem(index)}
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
                  key={`${page.pageId}:${page.heading ?? ""}`}
                  aria-current={index === activeIndex || undefined}
                  onPointerEnter={() => hoverSlashItem(index)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() =>
                    viewRef.current && runMention(viewRef.current, page)
                  }
                >
                  <span data-untitled={page.untitled || undefined}>
                    {page.label}
                  </span>
                </button>
              ))}
        </div>
      )}
      {!readOnly && (
        <div
          className="lyo-gutter"
          ref={gutter}
          data-visible={handleVisible}
          data-follow={!menu && hoverHandle?.follow ? "true" : undefined}
          aria-hidden={!handleVisible}
          style={{
            transform: handlePosition
              ? `translate3d(${handlePosition.left}px, ${handlePosition.top}px, 0)`
              : undefined,
          }}
        >
          <button
            type="button"
            aria-label="插入块"
            tabIndex={handleVisible ? undefined : -1}
            data-tooltip="插入块"
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => insertGutterBlock(event.altKey)}
          >
            <Icon name="plus" />
          </button>
          <button
            className="lyo-editor__block-handle"
            type="button"
            onMouseDown={(event) => {
              if (!toggleHandle) event.preventDefault();
            }}
            ref={gutterButton}
            aria-haspopup="menu"
            aria-expanded={menu}
            tabIndex={handleVisible ? undefined : -1}
            draggable={toggleHandle}
            onDragStart={(event) => {
              const target =
                toggleHandle && selectToggleBlock(handleTarget.topIndex);
              if (!target) {
                event.preventDefault();
                return;
              }
              const { view, selection } = target;
              const { dom, text, slice } = view.serializeForClipboard(
                selection.content(),
              );
              event.dataTransfer.setData("text/html", dom.innerHTML);
              event.dataTransfer.setData("text/plain", text);
              event.dataTransfer.effectAllowed = "copyMove";
              view.dragging = { slice, move: !event.altKey };
            }}
            onDragEnd={() => {
              const view = viewRef.current;
              if (view) view.dragging = null;
            }}
            onClick={() => {
              if (menu) {
                closeBlockMenu();
                viewRef.current?.focus();
                return;
              }
              const target = hoveredBlock.current ?? selectionTarget;
              if (target.itemPos === undefined)
                selectToggleBlock(target.topIndex);
              setMenuTarget({ ...target, position: handlePosition ?? null });
            }}
            aria-label="块操作"
            data-tooltip="块操作"
          >
            <Icon name="grip" />
          </button>
        </div>
      )}
      {menu && !readOnly && (
        <div
          className="lyo-menu lyo-editor__block-menu"
          role="menu"
          aria-label="块操作菜单"
          aria-activedescendant={
            submenu
              ? `${blockMenuIdRef.current}-${submenu}-item-${subActive}`
              : `${blockMenuIdRef.current}-item-${blockActive}`
          }
          tabIndex={-1}
          ref={blockMenu}
          onKeyDown={handleMenuKeys}
          onMouseDown={(event) => {
            if (
              event.target instanceof Element &&
              event.target.closest("button")
            )
              event.preventDefault();
          }}
        >
          {blockRows.map((row, index) => (
            <div key={row.label} className="lyo-editor__block-entry">
              {row.separator && (
                <div className="lyo-menu__separator" role="separator" />
              )}
              <button
                id={`${blockMenuIdRef.current}-item-${index}`}
                className="lyo-editor__block-row"
                type="button"
                role="menuitem"
                tabIndex={-1}
                data-index={index}
                data-submenu={row.submenu}
                data-danger={row.icon === "trash" || undefined}
                aria-current={blockActive === index || undefined}
                aria-label={`${row.label}${blockActive === index ? "，当前" : ""}`}
                aria-haspopup={row.submenu ? "menu" : undefined}
                aria-expanded={
                  row.submenu ? submenu === row.submenu : undefined
                }
                disabled={row.disabled}
                onPointerEnter={() => {
                  setBlockActive(index);
                  clearTimeout(submenuTimer.current);
                  if (submenu !== row.submenu) {
                    submenuTimer.current = setTimeout(
                      () => selectSubmenu(row.submenu ?? null),
                      120,
                    );
                  }
                }}
                onPointerLeave={() => clearTimeout(submenuTimer.current)}
                onClick={row.action}
              >
                <Icon name={row.icon} />
                <span>{row.label}</span>
                {row.submenu && <Icon name="chevron-right" />}
              </button>
              {row.submenu && submenu === row.submenu && (
                <div
                  className={`lyo-menu lyo-editor__block-submenu ${submenu === "color" ? "lyo-editor__block-colors" : "lyo-menu--compact"}`}
                  role="menu"
                  aria-label={row.label}
                  aria-activedescendant={`${blockMenuIdRef.current}-${submenu}-item-${subActive}`}
                  tabIndex={-1}
                  onPointerEnter={() => {
                    clearTimeout(submenuTimer.current);
                    setBlockActive(index);
                  }}
                >
                  {submenu === "convert"
                    ? menuConversions.map((option, index) => {
                        const active =
                          (listItem?.parent.type.name ??
                            blockNode?.type.name) === option.type &&
                          (option.type !== "heading" ||
                            blockNode?.attrs.level === option.attrs?.level);
                        const disabled =
                          !active &&
                          currentView &&
                          !convertTarget(
                            currentView.state,
                            blockTarget,
                            option,
                          );
                        return (
                          <button
                            id={`${blockMenuIdRef.current}-convert-item-${index}`}
                            type="button"
                            role="menuitemradio"
                            tabIndex={-1}
                            key={option.label}
                            data-index={index}
                            aria-checked={active}
                            aria-current={subActive === index || undefined}
                            aria-label={`${option.label}${subActive === index ? "，当前" : ""}`}
                            disabled={Boolean(disabled)}
                            onPointerEnter={() => setSubActive(index)}
                            onClick={() =>
                              runBlockAction((state) =>
                                convertTarget(state, blockTarget, option),
                              )
                            }
                          >
                            <Icon name={option.icon} />
                            <span>{option.label}</span>
                            {active && <Icon name="check" />}
                          </button>
                        );
                      })
                    : swatchKinds.map((kind, rowIndex) => (
                        <div
                          className="lyo-editor__color-group"
                          key={kind}
                          role="group"
                          aria-label={kind === "text" ? "文字颜色" : "背景颜色"}
                        >
                          <div className="lyo-slash__group-label">
                            {kind === "text" ? "文字颜色" : "背景颜色"}
                          </div>
                          <div className="lyo-editor__color-grid">
                            {semanticColors.map((color, index) => {
                              const item =
                                rowIndex * semanticColors.length + index;
                              return (
                                <ColorSwatch
                                  id={`${blockMenuIdRef.current}-color-item-${item}`}
                                  key={color}
                                  color={color}
                                  kind={kind}
                                  index={item}
                                  current={subActive === item}
                                  checked={blockColorActive(
                                    blockNode,
                                    kind,
                                    color,
                                  )}
                                  disabled={
                                    !blockColorSupported(blockNode, kind)
                                  }
                                  onPointerEnter={() => setSubActive(item)}
                                  onClick={() =>
                                    runBlockColor(color, kind === "background")
                                  }
                                />
                              );
                            })}
                          </div>
                        </div>
                      ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      <div
        className={`lyo-editor lyo-editor--${widthMode}`}
        data-doc-id={docId}
        data-read-only={readOnly ? "true" : "false"}
        ref={hostRef}
        data-diagram-slot={renderDiagramSlot ? "custom" : "default"}
      />
      {!readOnly && (
        <div
          className="lyo-editor__tail"
          aria-hidden="true"
          onMouseDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            const view = viewRef.current;
            if (!view?.editable) return;
            const { doc, schema } = view.state;
            const last = doc.lastChild;
            const tr = view.state.tr;
            const end = doc.content.size;
            const reuse =
              last?.type === schema.nodes.paragraph &&
              !last.content.size &&
              !Object.values(last.attrs).some(
                (value) => value && value !== "default",
              );
            if (!reuse) tr.insert(end, schema.nodes.paragraph.create());
            tr.setSelection(
              TextSelection.create(tr.doc, reuse ? end - 1 : end + 1),
            );
            view.dispatch(tr.scrollIntoView());
            view.focus();
          }}
        />
      )}
    </div>
  );
}
