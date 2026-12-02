import type { NodeType } from "prosemirror-model";
import type { EditorState } from "prosemirror-state";

export type BlockAction = "convert" | "move" | "duplicate" | "delete";

function blockAt(state: EditorState, index: number) {
  return state.doc.child(index);
}

function blockOffset(state: EditorState, index: number): number {
  let offset = 0;
  for (let current = 0; current < index; current += 1)
    offset += state.doc.child(current).nodeSize;
  return offset;
}

function blockType(state: EditorState, type: string): NodeType | undefined {
  return state.schema.nodes[type];
}

export function convertBlock(
  state: EditorState,
  index: number,
  type: string,
  attrs?: Record<string, unknown>,
): EditorState {
  const node = blockAt(state, index);
  const target = blockType(state, type);
  if (!target) return state;
  const position = blockOffset(state, index);
  const tr = state.tr.setNodeMarkup(position, target, attrs ?? node.attrs);
  return state.apply(tr);
}

export function duplicateBlockTransaction(state: EditorState, index: number) {
  const node = blockAt(state, index);
  const offset = blockOffset(state, index) + node.nodeSize;
  return state.tr.insert(offset, node.copy(node.content));
}

export function duplicateBlock(state: EditorState, index: number): EditorState {
  return state.apply(duplicateBlockTransaction(state, index));
}

export function deleteBlockTransaction(state: EditorState, index: number) {
  const offset = blockOffset(state, index);
  const node = blockAt(state, index);
  return state.tr.delete(offset, offset + node.nodeSize);
}

export function deleteBlock(state: EditorState, index: number): EditorState {
  return state.apply(deleteBlockTransaction(state, index));
}

export function moveBlock(
  state: EditorState,
  fromIndex: number,
  toIndex: number,
): EditorState {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= state.doc.childCount ||
    toIndex >= state.doc.childCount
  )
    return state;
  const source = blockAt(state, fromIndex);
  const sourceOffset = blockOffset(state, fromIndex);
  let tr = state.tr.delete(sourceOffset, sourceOffset + source.nodeSize);
  const adjusted = fromIndex < toIndex ? toIndex - 1 : toIndex;
  let targetOffset = 0;
  for (let current = 0; current < adjusted; current += 1)
    targetOffset += tr.doc.child(current).nodeSize;
  tr = tr.insert(targetOffset, source);
  return state.apply(tr);
}

export function copyBlockLink(
  _state: EditorState,
  index: number,
  docId: string,
): string {
  return `lyo://${encodeURIComponent(docId)}#block-${index}`;
}

export function setBlockSemanticColor(
  state: EditorState,
  index: number,
  color: string,
  background = false,
): EditorState {
  const node = blockAt(state, index);
  const markType = state.schema.marks[background ? "bg_color" : "text_color"];
  if (!markType) return state;
  const from = blockOffset(state, index) + 1;
  const to = from + node.content.size;
  return state.apply(state.tr.addMark(from, to, markType.create({ color })));
}
