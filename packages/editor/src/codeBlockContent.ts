import {
  type Fragment,
  type Node as ProseMirrorNode,
  Slice,
} from "prosemirror-model";
import type { Transform } from "prosemirror-transform";

export function stripCodeBlockMarks<T extends Transform>(tr: T): T {
  tr.doc.descendants((node, pos) => {
    if (!node.type.spec.code || !node.isTextblock) return;
    if (node.content.content.some((child) => child.marks.length))
      tr.removeMark(pos + 1, pos + node.nodeSize - 1);
    return false;
  });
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
