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

export type Rect = Box;
export type Placement =
  | "top"
  | "bottom"
  | "top-start"
  | "bottom-start"
  | "right-start"
  | "left-start";

export function visibleBoundary(element: HTMLElement): Rect {
  const win = element.ownerDocument.defaultView ?? window;
  let top = 0;
  let left = 0;
  let right = win.innerWidth;
  let bottom = win.innerHeight;
  for (
    let parent = element.parentElement;
    parent;
    parent = parent.parentElement
  ) {
    const style = win.getComputedStyle(parent);
    const clips = /^(auto|scroll|overlay|hidden|clip)$/;
    if (
      !clips.test(style.overflowX || style.overflow) &&
      !clips.test(style.overflowY || style.overflow)
    )
      continue;
    const rect = parent.getBoundingClientRect();
    top = Math.max(top, rect.top);
    left = Math.max(left, rect.left);
    right = Math.min(right, rect.right);
    bottom = Math.min(bottom, rect.bottom);
  }
  return {
    top,
    left,
    right,
    bottom,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

export function intersectsBoundary(anchor: Rect, boundary: Rect): boolean {
  return (
    boundary.width > 0 &&
    boundary.height > 0 &&
    anchor.bottom >= boundary.top &&
    anchor.top <= boundary.bottom &&
    anchor.right >= boundary.left &&
    anchor.left <= boundary.right
  );
}

export function computePosition({
  anchor,
  floating,
  placement,
  fallbacks,
  boundary,
  offset = 6,
  padding = 8,
}: {
  anchor: Rect;
  floating: { width: number; height: number };
  placement: Placement;
  fallbacks?: readonly Placement[];
  boundary: Rect;
  offset?: number;
  padding?: number;
}): Point & { placement: Placement; maxHeight?: number } {
  const minLeft = boundary.left + padding;
  const maxLeft = boundary.right - padding - floating.width;
  const minTop = boundary.top + padding;
  const maxTop = boundary.bottom - padding - floating.height;
  const candidates = [placement, ...(fallbacks ?? [])].map((candidate) => {
    const side = candidate === "right-start" || candidate === "left-start";
    const left =
      candidate === "right-start"
        ? anchor.right + offset
        : candidate === "left-start"
          ? anchor.left - offset - floating.width
          : candidate.endsWith("-start")
            ? anchor.left
            : anchor.left + (anchor.width - floating.width) / 2;
    const top = side
      ? anchor.top
      : candidate.startsWith("top")
        ? anchor.top - offset - floating.height
        : anchor.bottom + offset;
    return { placement: candidate, side, top, left };
  });
  const horizontalFit = ({ left }: { left: number }) =>
    left >= minLeft && left <= maxLeft;
  const fit = candidates.find((candidate) =>
    candidate.side
      ? maxTop >= minTop && horizontalFit(candidate)
      : candidate.top >= minTop && candidate.top <= maxTop,
  );
  if (fit)
    return {
      top: clamp(fit.top, minTop, maxTop),
      left: clamp(fit.left, minLeft, maxLeft),
      placement: fit.placement,
    };
  const bestSide = candidates.find(
    (candidate) => candidate.side && horizontalFit(candidate),
  );
  return {
    top: minTop,
    left: clamp(bestSide?.left ?? candidates[0].left, minLeft, maxLeft),
    placement: bestSide?.placement ?? placement,
    maxHeight: Math.max(0, boundary.height - padding * 2),
  };
}

export function watchFloating(
  element: HTMLElement,
  boundaryElement: HTMLElement,
  getAnchor: () => Rect | null,
  placement: Placement,
  fallbacks: readonly Placement[],
  onOutside?: () => void,
  offset?: number,
): (() => void) & { refresh: () => void } {
  const win = element.ownerDocument.defaultView ?? window;
  let frame = 0;
  const position = () => {
    const anchor = getAnchor();
    if (!anchor) {
      element.style.visibility = "hidden";
      onOutside?.();
      return;
    }
    const boundary = visibleBoundary(boundaryElement);
    if (!intersectsBoundary(anchor, boundary)) {
      element.style.visibility = "hidden";
      onOutside?.();
      return;
    }
    // Read the current size before writing styles. ResizeObserver schedules a
    // later refresh when the max width changes, so this frame never forces a
    // synchronous layout after a style write.
    const floating = element.getBoundingClientRect();
    element.style.maxHeight = "";
    element.style.maxWidth = `${Math.max(0, boundary.width - 16)}px`;
    const result = computePosition({
      anchor,
      floating,
      placement,
      fallbacks,
      boundary,
      offset,
    });
    element.style.top = `${result.top}px`;
    element.style.left = `${result.left}px`;
    element.style.maxHeight =
      result.maxHeight === undefined ? "" : `${result.maxHeight}px`;
    element.style.visibility = "visible";
    element.dataset.placement = result.placement;
  };
  const schedule = () => {
    if (frame) return;
    frame = win.requestAnimationFrame(() => {
      frame = 0;
      position();
    });
  };
  position();
  const size =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(schedule)
      : undefined;
  size?.observe(element);
  win.addEventListener("scroll", schedule, true);
  win.addEventListener("resize", schedule);
  const stop = (() => {
    size?.disconnect();
    win.cancelAnimationFrame(frame);
    win.removeEventListener("scroll", schedule, true);
    win.removeEventListener("resize", schedule);
  }) as (() => void) & { refresh: () => void };
  stop.refresh = schedule;
  return stop;
}
