import type { ResolvedPos } from "prosemirror-model";
import { type Selection, TextSelection } from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import { visibleBoundary } from "./floating";

export function codeCaretEligible(
  selection: Selection,
  focused: boolean,
  composing: boolean,
): boolean {
  return (
    focused &&
    !composing &&
    selection instanceof TextSelection &&
    selection.empty &&
    selection.$head.parent.type.name === "code_block"
  );
}

export function codeCaretSide({ parent, parentOffset }: ResolvedPos): 1 | -1 {
  return parentOffset === 0 ||
    parent.textBetween(parentOffset - 1, parentOffset) === "\n"
    ? 1
    : -1;
}

function codeCaretCoords(view: EditorView, pre: HTMLElement) {
  const { head, $head } = view.state.selection;
  const side = codeCaretSide($head);
  // IME recovery can leave ProseMirror's DOM position temporarily detached.
  const { node, offset } = view.domAtPos(head, side);
  const length = node.nodeValue?.length ?? node.childNodes.length;
  if (!pre.contains(node) || offset > length) return;
  const preferred = view.coordsAtPos(head, side);
  if (side === 1 || pre.dataset.wrap !== "true") return preferred;

  const other = view.coordsAtPos(head, 1);
  // The two sides can also use different glyph metrics on the same row.
  if (preferred.top < other.bottom && other.top < preferred.bottom)
    return preferred;
  const selection = pre.ownerDocument.getSelection();
  if (!selection?.isCollapsed || !selection.rangeCount) return preferred;
  const range = selection.getRangeAt(0);
  if (!pre.contains(range.startContainer)) return preferred;
  const { top, bottom } = range.getBoundingClientRect();
  if (bottom > top && top < other.bottom && other.top < bottom) return other;
  return preferred;
}

export function codeCaretDecorations(
  view: EditorView | null,
  state: EditorView["state"],
  composing: boolean,
): DecorationSet {
  if (!hasCodeCaret(view, composing, state.selection))
    return DecorationSet.empty;

  const { $head } = state.selection;
  return DecorationSet.create(state.doc, [
    Decoration.node($head.before(), $head.after(), {
      "data-caret-overlay": "",
    }),
  ]);
}

export function hasCodeCaret(
  view: EditorView | null,
  composing: boolean,
  selection = view?.state.selection,
): boolean {
  return Boolean(
    view?.editable &&
      selection &&
      codeCaretEligible(
        selection,
        view.hasFocus() && view.dom.ownerDocument.hasFocus(),
        composing || view.composing,
      ),
  );
}

export function watchCodeCaretPosition(
  view: EditorView,
  caret: HTMLElement,
  head: number,
): () => void {
  const shell = caret.parentElement;
  const codeBlock = view.nodeDOM(view.state.selection.$head.before());
  const pre =
    codeBlock instanceof HTMLElement && codeBlock.querySelector("pre");
  const document = caret.ownerDocument;
  const win = document.defaultView;
  if (!shell || !pre || !win?.Range.prototype.getClientRects) return () => {};

  const viewport = win.visualViewport;
  const position = () => {
    if (
      view.isDestroyed ||
      view.state.selection.head !== head ||
      !view.dom.contains(pre)
    )
      return;
    const coords = codeCaretCoords(view, pre);
    const lineHeight = Number.parseFloat(win.getComputedStyle(pre).lineHeight);
    if (
      !coords ||
      !Number.isFinite(coords.left) ||
      !(coords.bottom > coords.top && coords.bottom - coords.top <= lineHeight)
    ) {
      caret.removeAttribute("data-positioned");
      caret.style.visibility = "hidden";
      return;
    }
    caret.toggleAttribute("data-positioned", true);
    const { left, top, bottom } = coords;
    const boundary = visibleBoundary(pre);
    const rect = pre.getBoundingClientRect();
    const clippedTop = Math.max(top, boundary.top, rect.top);
    const clippedBottom = Math.min(bottom, boundary.bottom, rect.bottom);
    if (
      !(clippedBottom > clippedTop) ||
      left < Math.max(rect.left, boundary.left) ||
      left >= Math.min(rect.right, boundary.right)
    ) {
      caret.style.visibility = "hidden";
      return;
    }
    const shellRect = shell.getBoundingClientRect();
    const scale = win.devicePixelRatio * (viewport?.scale ?? 1);
    const align = (value: number) => Math.round(value * scale) / scale;
    caret.style.left = `${align(left) - shellRect.left}px`;
    caret.style.top = `${align(clippedTop) - shellRect.top}px`;
    caret.style.height = `${clippedBottom - clippedTop}px`;
    caret.style.visibility = "visible";
  };

  let frame = 0;
  const schedule = () => {
    if (frame) return;
    frame = win.requestAnimationFrame(() => {
      frame = 0;
      position();
    });
  };
  position();
  for (const animation of caret.getAnimations?.() ?? [])
    animation.currentTime = 0;
  const size =
    typeof ResizeObserver === "function" && new ResizeObserver(schedule);
  if (size) {
    size.observe(view.dom);
    size.observe(pre);
  }
  win.addEventListener("scroll", schedule, true);
  win.addEventListener("resize", schedule);
  viewport?.addEventListener("resize", schedule);
  document.addEventListener("selectionchange", schedule);
  document.fonts?.addEventListener("loadingdone", schedule);
  document.fonts?.addEventListener("loadingerror", schedule);
  return () => {
    if (size) size.disconnect();
    win.cancelAnimationFrame(frame);
    win.removeEventListener("scroll", schedule, true);
    win.removeEventListener("resize", schedule);
    viewport?.removeEventListener("resize", schedule);
    document.removeEventListener("selectionchange", schedule);
    document.fonts?.removeEventListener("loadingdone", schedule);
    document.fonts?.removeEventListener("loadingerror", schedule);
    caret.removeAttribute("data-positioned");
    caret.style.visibility = "hidden";
  };
}
