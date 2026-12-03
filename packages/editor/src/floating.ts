import type { EditorView } from "prosemirror-view";

export type Box = {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};
export type Point = { top: number; left: number };

export function safeCoords(view: EditorView, pos: number): Box | null {
  try {
    const rect = view.coordsAtPos(pos);
    if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.left))
      return null;
    const width = Math.max(0, rect.right - rect.left);
    const height = Math.max(0, rect.bottom - rect.top);
    return {
      top: rect.top,
      left: rect.left,
      right: rect.right,
      bottom: rect.bottom,
      width,
      height,
    };
  } catch {
    return null;
  }
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

export function scrollParent(element: HTMLElement | null): HTMLElement | null {
  let current = element?.parentElement ?? null;
  while (current) {
    const style =
      typeof getComputedStyle === "function"
        ? getComputedStyle(current)
        : undefined;
    if (
      style &&
      /(auto|scroll|overlay)/.test(
        `${style.overflow}${style.overflowY}${style.overflowX}`,
      )
    )
      return current;
    current = current.parentElement;
  }
  return null;
}

export function placeAbove(
  anchor: Box,
  size: { width: number; height: number },
  shell: { width: number; height: number },
  visible: { width: number; height: number } = shell,
  gap = 8,
): Point {
  const maxLeft = Math.max(0, visible.width - size.width);
  const left = clamp(
    anchor.left + (anchor.width - size.width) / 2,
    gap,
    maxLeft - gap,
  );
  const above = anchor.top - size.height - gap;
  const below = anchor.bottom + gap;
  const top =
    above >= gap
      ? above
      : clamp(below, gap, Math.max(gap, shell.height - size.height - gap));
  return { top, left };
}
