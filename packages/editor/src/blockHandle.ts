import type { Node as ProseMirrorNode } from "prosemirror-model";
import type { EditorView } from "prosemirror-view";
import { tokens } from "../../design-tokens/src";
import { isBlockList } from "./blockActions";

const gutterWidth = Number.parseFloat(tokens["size-gutter"]);
const gutterGap = Number.parseFloat(tokens["space-2"]);
const gutterHeight = Number.parseFloat(tokens["size-control"]);
// Narrow layouts have no room left of the content column; keep the handle on screen.
const gutterViewportInset = 4;
export const blockHandleLeaveDelay = 200;

export type BlockHandleTarget = { topIndex: number; itemPos?: number };

export type BlockHandleHit = {
  pos: number;
  top: number;
  left: number;
  height: number;
};

type BlockRect = Pick<DOMRect, "top" | "bottom">;
type AnchorRect = Pick<DOMRect, "top" | "bottom" | "left" | "right">;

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

export function firstLineRect(
  view: EditorView,
  pos: number,
): AnchorRect | null {
  try {
    return view.coordsAtPos(pos) ?? null;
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
  const kind = view.state.doc.resolve(pos).parent.isTextblock
    ? "line"
    : "block";
  return gutterPosition(view, pos, rect, kind);
}

export function hoveredBlockHandlePosition(
  view: EditorView,
  pos: number,
  block: Element,
  pointer?: { left: number; top: number },
): BlockHandleHit {
  const node = view.state.doc.nodeAt(pos);
  let textStart: number | undefined;
  // The pointer can pick a paragraph inside a container. Keep the container
  // position as the action target.
  if (node && !node.isAtom && !node.isTextblock && pointer) {
    const hit = posAtCoords(view, pointer.left, pointer.top);
    if (hit !== null && hit > pos && hit < pos + node.nodeSize) {
      const at = view.state.doc.resolve(hit);
      if (at.parent.isTextblock && !view.props.nodeViews?.[at.parent.type.name])
        textStart = at.start();
    }
  }
  if (
    textStart === undefined &&
    node &&
    !node.isAtom &&
    !view.props.nodeViews?.[node.type.name]
  ) {
    if (node.isTextblock) textStart = pos + 1;
    else
      node.descendants((child, offset) => {
        if (
          textStart !== undefined ||
          child.isAtom ||
          view.props.nodeViews?.[child.type.name]
        )
          return false;
        if (child.isTextblock) textStart = pos + offset + 2;
        return !child.isTextblock;
      });
  }
  const line = textStart === undefined ? null : firstLineRect(view, textStart);
  return line
    ? gutterPosition(view, pos, line, "line")
    : gutterPosition(view, pos, block.getBoundingClientRect(), "block");
}

function gutterPosition(
  view: EditorView,
  pos: number,
  rect: AnchorRect,
  kind: "line" | "block",
  leadingEdge?: number,
): BlockHandleHit {
  const shell = view.dom.closest<HTMLElement>(".lyo-editor__shell");
  const editor = view.dom.closest<HTMLElement>(".lyo-editor");
  const shellRect = shell?.getBoundingClientRect();
  const shellLeft = shellRect?.left ?? 0;
  const left = Math.max(
    (leadingEdge === undefined
      ? blockHandleLeft(editor?.getBoundingClientRect() ?? shellRect ?? rect)
      : leadingEdge - gutterWidth - gutterGap) - shellLeft,
    gutterViewportInset - shellLeft,
  );
  // ProseMirror can return four coordinates instead of a DOMRect with height.
  const height = rect.bottom - rect.top;
  const offset =
    kind === "line" && height > 0 ? (height - gutterHeight) / 2 : 0;
  const top = rect.top + offset - (shellRect?.top ?? 0);
  return { pos, top, left, height: Math.max(1, height) };
}

function listItemAtY(
  view: EditorView,
  list: ProseMirrorNode,
  pos: number,
  y: number,
): number | undefined {
  const entries: { pos: number; node: ProseMirrorNode }[] = [];
  list.forEach((node, offset) => {
    entries.push({ pos: pos + 1 + offset, node });
  });
  let missingDOM = false;
  const index = blockIndexAtY(
    entries.length,
    (index) => {
      const dom = view.nodeDOM(entries[index].pos);
      if (dom instanceof Element) return dom.getBoundingClientRect();
      missingDOM = true;
      return { top: y, bottom: y };
    },
    y,
  );
  if (index === null || missingDOM) return undefined;
  const item = entries[index];
  if (!(view.nodeDOM(item.pos) instanceof Element)) return undefined;
  let hit = item.pos;
  item.node.forEach((child, offset) => {
    if (!isBlockList(child)) return;
    const childPos = item.pos + 1 + offset;
    const dom = view.nodeDOM(childPos);
    if (!(dom instanceof Element)) return;
    const { top, bottom } = dom.getBoundingClientRect();
    if (y >= top && y < bottom)
      hit = listItemAtY(view, child, childPos, y) ?? hit;
  });
  return hit;
}

export function blockHandleTargetAtY(
  view: EditorView,
  offsets: readonly number[],
  fallbackRect: BlockRect,
  y: number,
): BlockHandleTarget | null {
  const topIndex = blockIndexAtY(
    offsets.length,
    (index) => {
      const dom = view.nodeDOM(offsets[index]);
      return dom instanceof Element
        ? dom.getBoundingClientRect()
        : fallbackRect;
    },
    y,
  );
  if (topIndex === null) return null;
  const node = view.state.doc.child(topIndex);
  const itemPos = isBlockList(node)
    ? listItemAtY(view, node, offsets[topIndex], y)
    : undefined;
  return { topIndex, itemPos };
}

export function listItemHandlePosition(
  view: EditorView,
  pos: number,
): BlockHandleHit | null {
  const item = view.state.doc.nodeAt(pos);
  const dom = view.nodeDOM(pos);
  if (!item || !(dom instanceof Element)) return null;
  const rect = dom.getBoundingClientRect();
  const first = item.firstChild;
  const firstBlock = view.nodeDOM(pos + 1);
  const hasText =
    first?.isTextblock &&
    !view.props.nodeViews?.[first.type.name] &&
    firstBlock instanceof Element;
  const line = hasText ? firstLineRect(view, pos + 2) : null;
  const leadingEdge =
    item.type.name === "task_item"
      ? rect.left
      : (dom.parentElement?.getBoundingClientRect().left ?? rect.left);
  return line
    ? gutterPosition(view, pos, line, "line", leadingEdge)
    : gutterPosition(
        view,
        pos,
        hasText ? firstBlock.getBoundingClientRect() : rect,
        "block",
        leadingEdge,
      );
}

export function blockHandleTargetAtDOM(
  view: EditorView,
  target: Element,
  topIndex: number,
): BlockHandleTarget {
  const result: BlockHandleTarget = { topIndex };
  if (!isBlockList(view.state.doc.child(topIndex))) return result;
  for (
    let element: Element | null = target;
    element && element !== view.dom;
    element = element.parentElement
  ) {
    if (element.tagName !== "LI") continue;
    const at = view.state.doc.resolve(view.posAtDOM(element, 0));
    for (let depth = 1; depth < at.depth; depth += 2) {
      if (!isBlockList(at.node(depth))) break;
      if (view.nodeDOM(at.before(depth + 1)) === element)
        return { topIndex, itemPos: at.before(depth + 1) };
    }
  }
  return result;
}

export const blockHandleAt = blockHandlePosition;
