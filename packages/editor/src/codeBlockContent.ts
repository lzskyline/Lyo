import {
  type Fragment,
  type Node as ProseMirrorNode,
  Slice,
} from "prosemirror-model";
import { AddMarkStep, type Transform } from "prosemirror-transform";

/**
 * Ranges a transform can have introduced marks into, in final positions. A
 * full-document walk would cost O(document) on every keystroke.
 */
function touchedRanges(tr: Transform): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const changed = tr.changedRange();
  if (changed) ranges.push([changed.from, changed.to]);
  // Mark steps keep the size map empty, so changedRange() skips them.
  tr.steps.forEach((step, index) => {
    if (!(step instanceof AddMarkStep)) return;
    const rest = tr.mapping.slice(index + 1);
    ranges.push([rest.map(step.from, -1), rest.map(step.to, 1)]);
  });
  return ranges;
}

export function stripCodeBlockMarks<T extends Transform>(tr: T): T {
  const visit = (node: ProseMirrorNode, pos: number): boolean | undefined => {
    if (!node.type.spec.code || !node.isTextblock) return undefined;
    if (node.content.content.some((child) => child.marks.length))
      tr.removeMark(pos + 1, pos + node.nodeSize - 1);
    return false;
  };
  if (!tr.steps.length) {
    tr.doc.descendants(visit);
    return tr;
  }
  for (const [from, to] of touchedRanges(tr)) {
    const start = Math.max(0, from);
    const end = Math.min(tr.doc.content.size, to);
    if (end < start) continue;
    tr.doc.nodesBetween(start, end, visit);
  }
  return tr;
}

export function projectCodeBlockMarks<Id>(
  tr: Transform,
  mapping: Map<Id, ProseMirrorNode | ProseMirrorNode[]>,
): void {
  const raw = tr.doc;
  stripCodeBlockMarks(tr);
  if (raw === tr.doc) return;
  // Loro also uses this cache to resolve PM selections to CRDT cursors.
  // Keep rebuilt ancestor nodes associated with their existing containers.
  const projected = new Map([[raw, tr.doc]]);
  raw.descendants((node, pos) => {
    if (node.isText) return false;
    const unmarked = tr.doc.nodeAt(pos);
    if (!unmarked || unmarked === node) return false;
    projected.set(node, unmarked);
    return !node.isTextblock;
  });
  for (const [id, node] of mapping) {
    if (Array.isArray(node)) continue;
    const unmarked = projected.get(node);
    if (unmarked) mapping.set(id, unmarked);
  }
}

export function closeCodeEdges(slice: Slice): Slice {
  const close = (depth: number, first: boolean) => {
    let content: Fragment | undefined = slice.content;
    for (let level = 0; content && level < depth; level += 1) {
      const child: ProseMirrorNode | null = first
        ? content.firstChild
        : content.lastChild;
      if (child?.type.spec.code) return level;
      content = child?.content;
    }
    return depth;
  };
  return new Slice(
    slice.content,
    close(slice.openStart, true),
    close(slice.openEnd, false),
  );
}
