import { type Selection, TextSelection } from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import { visibleBoundary } from "./floating";

export function codeEmptyLineCaret(
  selection: Selection,
  focused: boolean,
  composing: boolean,
): boolean {
  if (
    !focused ||
    composing ||
    !(selection instanceof TextSelection) ||
    !selection.empty ||
    selection.$head.parent.type.name !== "code_block"
  )
    return false;
  const { parent, parentOffset } = selection.$head;
  const text = parent.textContent;
  return (
    text.length > 0 &&
    (parentOffset === 0 || text[parentOffset - 1] === "\n") &&
    (parentOffset === text.length || text[parentOffset] === "\n")
  );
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
      codeEmptyLineCaret(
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
  if (!shell || !pre || !win) return () => {};

  const position = () => {
    if (
      view.isDestroyed ||
      view.state.selection.head !== head ||
      !view.dom.contains(pre)
    )
      return;
    const { left, top, bottom } = view.coordsAtPos(head, 1);
    const boundary = visibleBoundary(pre);
    const rect = pre.getBoundingClientRect();
    const clippedTop = Math.max(top, boundary.top, rect.top);
    const clippedBottom = Math.min(bottom, boundary.bottom, rect.bottom);
    if (
      !Number.isFinite(left) ||
      !(clippedBottom > clippedTop) ||
      left < Math.max(rect.left, boundary.left) ||
      left >= Math.min(rect.right, boundary.right)
    ) {
      caret.style.visibility = "hidden";
      return;
    }
    const shellRect = shell.getBoundingClientRect();
    caret.style.left = `${left - shellRect.left}px`;
    caret.style.top = `${clippedTop - shellRect.top}px`;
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
  const size =
    typeof ResizeObserver === "function" && new ResizeObserver(schedule);
  if (size) {
    size.observe(view.dom);
    size.observe(pre);
  }
  win.addEventListener("scroll", schedule, true);
  win.addEventListener("resize", schedule);
  document.fonts?.addEventListener("loadingdone", schedule);
  document.fonts?.addEventListener("loadingerror", schedule);
  return () => {
    if (size) size.disconnect();
    win.cancelAnimationFrame(frame);
    win.removeEventListener("scroll", schedule, true);
    win.removeEventListener("resize", schedule);
    document.fonts?.removeEventListener("loadingdone", schedule);
    document.fonts?.removeEventListener("loadingerror", schedule);
  };
}
