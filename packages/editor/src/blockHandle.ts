import type { EditorView } from "prosemirror-view";

const gutterWidth = 48;
const gutterGap = 8;
export const blockHandleLeaveDelay = 200;

export type BlockHandleHit = {
  pos: number;
  top: number;
  left: number;
  height: number;
};

type BlockRect = Pick<DOMRect, "top" | "bottom">;

export function blockIndexAtY(
  count: number,
  rectAt: (index: number) => BlockRect,
  y: number,
): number | null {
  if (!count) return null;
  let first = 0;
  let last = count - 1;
  while (first < last) {
    const index = Math.floor((first + last) / 2);
    const midline = (rectAt(index).bottom + rectAt(index + 1).top) / 2;
    if (y < midline) last = index;
    else first = index + 1;
  }
  return first;
}

export function blockHandleLeft(editorRect: Pick<DOMRect, "left">): number {
  return editorRect.left - gutterWidth - gutterGap;
}

export function posAtCoords(
  view: EditorView,
  left: number,
  top: number,
): number | null {
  try {
    const result = view.posAtCoords({ left, top });
    return result?.pos ?? null;
  } catch {
    return null;
  }
}

export function firstLineRect(view: EditorView, pos: number): DOMRect | null {
  try {
    const coords = view.coordsAtPos(pos);
    if (!coords) return null;
    return coords as DOMRect;
  } catch {
    return null;
  }
}

export function blockHandlePosition(
  view: EditorView,
  pos: number,
): BlockHandleHit | null {
  const rect = firstLineRect(view, pos);
  return rect && gutterPosition(view, pos, rect);
}

export function hoveredBlockHandlePosition(
  view: EditorView,
  pos: number,
  block: Element,
): BlockHandleHit {
  const node = view.state.doc.nodeAt(pos);
  let textStart: number | undefined;
  if (node && !node.isAtom && !view.props.nodeViews?.[node.type.name]) {
    if (node.isTextblock) textStart = pos + 1;
    else
      node.descendants((child, offset) => {
        if (textStart !== undefined) return false;
        if (child.isTextblock) textStart = pos + offset + 2;
        return !child.isTextblock;
      });
  }
  const line = textStart === undefined ? null : firstLineRect(view, textStart);
  return gutterPosition(view, pos, line ?? block.getBoundingClientRect());
}

function gutterPosition(
  view: EditorView,
  pos: number,
  rect: DOMRect,
): BlockHandleHit {
  const shell = view.dom.closest<HTMLElement>(".lyo-editor__shell");
  const editor = view.dom.closest<HTMLElement>(".lyo-editor");
  const shellRect = shell?.getBoundingClientRect();
  const left =
    blockHandleLeft(editor?.getBoundingClientRect() ?? shellRect ?? rect) -
    (shellRect?.left ?? 0);
  const top = rect.top - (shellRect?.top ?? 0);
  return { pos, top, left, height: Math.max(1, rect.bottom - rect.top) };
}

export const blockHandleAt = blockHandlePosition;
