import type { EditorView } from "prosemirror-view";

export type BlockHandleHit = {
  pos: number;
  top: number;
  left: number;
  height: number;
};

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
  if (!rect) return null;
  const shell = view.dom.closest<HTMLElement>(".lyo-editor__shell");
  const editor = view.dom.closest<HTMLElement>(".lyo-editor");
  const editorRect = editor?.getBoundingClientRect();
  const shellRect = shell?.getBoundingClientRect();
  const left =
    (editorRect?.left ?? shellRect?.left ?? rect.left) -
    48 -
    8 -
    (shellRect?.left ?? 0);
  const top = rect.top - (shellRect?.top ?? 0);
  return { pos, top, left, height: Math.max(1, rect.bottom - rect.top) };
}

export const blockHandleAt = blockHandlePosition;
