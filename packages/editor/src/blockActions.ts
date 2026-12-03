import {
  Fragment,
  type NodeType,
  type Node as ProseMirrorNode,
} from "prosemirror-model";
import type { EditorState, Transaction } from "prosemirror-state";
import type { SemanticColor } from "../../doc-schema/src/generated/schema";
import { normalizeSemanticColor } from "./schema";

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

export function moveBlockTransaction(
  state: EditorState,
  fromIndex: number,
  toIndex: number,
): Transaction | null {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= state.doc.childCount ||
    toIndex >= state.doc.childCount
  )
    return null;
  const source = blockAt(state, fromIndex);
  const sourceOffset = blockOffset(state, fromIndex);
  const tr = state.tr.delete(sourceOffset, sourceOffset + source.nodeSize);
  let targetOffset = 0;
  const targetIndex = toIndex;
  for (
    let current = 0;
    current < targetIndex && current < tr.doc.childCount;
    current += 1
  )
    targetOffset += tr.doc.child(current).nodeSize;
  return tr.insert(targetOffset, source);
}

export function setBlockSemanticColorTransaction(
  state: EditorState,
  index: number,
  color: SemanticColor | string,
  background = false,
): Transaction | null {
  if (index < 0 || index >= state.doc.childCount) return null;
  const node = blockAt(state, index);
  const normalized = normalizeSemanticColor(color);
  const offset = blockOffset(state, index);
  if (node.type.name === "table" && background) {
    const tr = state.tr;
    node.descendants((child, pos) => {
      if (
        child.type.spec.tableRole !== "cell" &&
        child.type.spec.tableRole !== "header_cell"
      )
        return;
      tr.setNodeMarkup(offset + 1 + pos, undefined, {
        ...child.attrs,
        background: normalized,
      });
      return false;
    });
    return tr;
  }
  if (node.type.name === "callout" && background) {
    return state.tr.setNodeMarkup(offset, undefined, {
      ...node.attrs,
      tone: normalized,
    });
  }
  const markType = state.schema.marks[background ? "bg_color" : "text_color"];
  if (!markType || node.content.size === 0) return state.tr;
  const from = offset + 1;
  const to = from + node.content.size;
  return normalized === "default"
    ? state.tr.removeMark(from, to, markType)
    : state.tr.addMark(from, to, markType.create({ color: normalized }));
}

const listTypes = new Set(["bullet_list", "ordered_list", "task_list"]);
const textWrappers = new Set(["blockquote", "callout", "toggle"]);

function convertText(
  node: ProseMirrorNode,
  target: NodeType,
  attrs?: Record<string, unknown>,
): ProseMirrorNode | null {
  if (!node.isTextblock) return null;
  const schema = target.schema;
  if (target.spec.code) {
    if (
      node.content.content.some(
        (child) => !child.isText && child.type.name !== "hard_break",
      )
    )
      return null;
    const text = node.textBetween(0, node.content.size, "", "\n");
    return target.createChecked(attrs, text ? schema.text(text) : null);
  }
  if (node.type.spec.code) {
    const lines = node.textContent.split("\n");
    const content: ProseMirrorNode[] = [];
    for (const [index, line] of lines.entries()) {
      if (index) content.push(schema.nodes.hard_break.create());
      if (line) content.push(schema.text(line));
    }
    return target.createChecked(attrs, content);
  }
  return target.validContent(node.content)
    ? target.createChecked(attrs, node.content)
    : null;
}

export function convertBlockTransaction(
  state: EditorState,
  index: number,
  type: string,
  attrs?: Record<string, unknown>,
): Transaction | null {
  if (index < 0 || index >= state.doc.childCount) return null;
  const node = blockAt(state, index);
  const target = blockType(state, type);
  if (!target) return null;
  if (
    node.type === target &&
    (!attrs ||
      Object.entries(attrs).every(([key, value]) => node.attrs[key] === value))
  )
    return state.tr;
  const offset = blockOffset(state, index);
  const sourceList = listTypes.has(node.type.name);
  const sourceBlocks = sourceList
    ? node.content.content.flatMap((item) => item.content.content)
    : textWrappers.has(node.type.name)
      ? node.content.content
      : [node];
  let replacement: Fragment;
  if (target.isTextblock) {
    if (node.isTextblock && !target.spec.code && !node.type.spec.code)
      return state.tr.setBlockType(
        offset + 1,
        offset + node.nodeSize - 1,
        target,
        attrs,
      );
    const converted = sourceBlocks.map((block) =>
      convertText(block, target, attrs),
    );
    if (converted.some((block) => block === null)) return null;
    replacement = Fragment.fromArray(
      converted.filter((block) => block !== null),
    );
  } else if (listTypes.has(type)) {
    const item =
      state.schema.nodes[type === "task_list" ? "task_item" : "list_item"];
    const entries = sourceList
      ? node.content.content.map((child) =>
          item.createChecked(child.attrs, child.content),
        )
      : sourceBlocks.map((child) => item.createChecked(null, child));
    replacement = Fragment.from(target.createChecked(attrs, entries));
  } else if (textWrappers.has(type)) {
    replacement = Fragment.from(target.createChecked(attrs, sourceBlocks));
  } else {
    return null;
  }
  if (!state.doc.canReplace(index, index + 1, replacement)) return null;
  return state.tr.replaceWith(offset, offset + node.nodeSize, replacement);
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
