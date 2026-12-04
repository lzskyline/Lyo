import {
  Fragment,
  type NodeType,
  type Node as ProseMirrorNode,
  Slice,
} from "prosemirror-model";
import {
  type EditorState,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { ReplaceStep, StepMap } from "prosemirror-transform";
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
  const tr = moveBlockTransaction(state, fromIndex, toIndex);
  return tr ? state.apply(tr) : state;
}

export function moveBlockTransaction(
  state: EditorState,
  fromIndex: number,
  toIndex: number,
): Transaction | null {
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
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
  for (let current = 0; current < toIndex; current += 1)
    targetOffset += tr.doc.child(current).nodeSize;
  tr.insert(targetOffset, source);
  const { selection } = state;
  if (
    selection.from >= sourceOffset &&
    selection.to <= sourceOffset + source.nodeSize
  ) {
    const movedSelection = selection
      .getBookmark()
      .map(StepMap.offset(targetOffset - sourceOffset));
    tr.setSelection(movedSelection.resolve(tr.doc));
  }
  return tr;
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
  return colorBlockContent(state, node, offset, normalized, background);
}

function colorBlockContent(
  state: EditorState,
  node: ProseMirrorNode,
  offset: number,
  normalized: SemanticColor,
  background: boolean,
): Transaction {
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

export function isBlockList(node: ProseMirrorNode): boolean {
  return listTypes.has(node.type.name);
}

export function listItemAt(state: Pick<EditorState, "doc">, pos: number) {
  if (!Number.isInteger(pos) || pos < 0 || pos >= state.doc.content.size)
    return null;
  const at = state.doc.resolve(pos);
  const node = at.nodeAfter;
  if (
    !node ||
    (node.type.name !== "list_item" && node.type.name !== "task_item") ||
    at.textOffset ||
    !isBlockList(at.parent)
  )
    return null;
  return { at, node, parent: at.parent, index: at.index() };
}

export function deleteBlockTransactionAtPos(
  state: EditorState,
  pos: number,
): Transaction | null {
  const item = listItemAt(state, pos);
  if (!item) return null;
  if (item.parent.childCount > 1)
    return state.tr.delete(pos, pos + item.node.nodeSize);
  // Remove the empty list and keep its containing item or document valid.
  const before = item.at.before();
  const after = before + item.parent.nodeSize;
  const outside = state.doc.resolve(before);
  const index = outside.index();
  return outside.parent.canReplace(index, index + 1)
    ? state.tr.delete(before, after)
    : state.tr.replaceWith(
        before,
        after,
        state.schema.nodes.paragraph.create(),
      );
}

export function duplicateBlockTransactionAtPos(
  state: EditorState,
  pos: number,
): Transaction | null {
  const item = listItemAt(state, pos);
  return item ? state.tr.insert(pos + item.node.nodeSize, item.node) : null;
}

export function moveBlockTransactionAtPos(
  state: EditorState,
  pos: number,
  delta: -1 | 1,
): Transaction | null {
  const item = listItemAt(state, pos);
  const sibling = item?.parent.maybeChild(item.index + delta);
  if (!item || !sibling) return null;
  const start = delta < 0 ? pos - sibling.nodeSize : pos;
  const end = start + item.node.nodeSize + sibling.nodeSize;
  const tr = state.tr.replaceWith(
    start,
    end,
    delta < 0 ? [item.node, sibling] : [sibling, item.node],
  );
  const { selection } = state;
  if (selection.from >= start && selection.to <= end) {
    const boundary = delta < 0 ? pos : pos + item.node.nodeSize;
    const withinFirst = selection.to <= boundary && selection.from < boundary;
    const withinSecond = selection.from >= boundary;
    if (withinFirst || withinSecond) {
      const shift = withinFirst ? end - boundary : start - boundary;
      tr.setSelection(
        selection.getBookmark().map(StepMap.offset(shift)).resolve(tr.doc),
      );
    }
  }
  return tr;
}

export function setBlockSemanticColorTransactionAtPos(
  state: EditorState,
  pos: number,
  color: SemanticColor | string,
  background = false,
): Transaction | null {
  const item = listItemAt(state, pos);
  return item
    ? colorBlockContent(
        state,
        item.node,
        pos,
        normalizeSemanticColor(color),
        background,
      )
    : null;
}

export function insertBlockTransactionAtPos(
  state: EditorState,
  pos: number,
  before = false,
): Transaction | null {
  const item = listItemAt(state, pos);
  if (!item) return null;
  const paragraph = state.schema.nodes.paragraph.create();
  const sibling = item.node.type.createChecked(null, paragraph);
  const offset = before ? pos : pos + item.node.nodeSize;
  const tr = state.tr.insert(offset, sibling);
  return tr.setSelection(TextSelection.create(tr.doc, offset + 2));
}

export function copyBlockLinkAtPos(
  state: EditorState,
  pos: number,
  docId: string,
): string | null {
  const item = listItemAt(state, pos);
  if (!item) return null;
  const { at } = item;
  if (at.depth % 2 === 0) return null;
  const path: number[] = [];
  for (let depth = 1; depth <= at.depth; depth += 2) {
    const list = at.node(depth);
    if (!isBlockList(list)) return null;
    let index = at.index(depth);
    if (depth > 1) {
      const enclosingItem = at.node(depth - 1);
      // Sibling sublists beneath one item share the same ordinal space.
      for (let n = 0; n < at.index(depth - 1); n++) {
        const previous = enclosingItem.child(n);
        if (isBlockList(previous)) index += previous.childCount;
      }
    }
    path.push(index);
  }
  return `${copyBlockLink(state, at.index(0), docId)}-item-${path.join("-")}`;
}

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

export function convertBlockTransactionAtPos(
  state: EditorState,
  pos: number,
  type: string,
  attrs?: Record<string, unknown>,
): Transaction | null {
  const item = listItemAt(state, pos);
  const target = blockType(state, type);
  if (!item || !target) return null;
  const { node, parent, index } = item;
  if (type === "list_item" || type === "task_item") {
    if (!target.validContent(node.content)) return null;
    const replacement = target.createChecked(attrs ?? node.attrs, node.content);
    return parent.canReplace(index, index + 1, Fragment.from(replacement))
      ? state.tr.replaceWith(pos, pos + node.nodeSize, replacement)
      : null;
  }
  if (target === parent.type) return state.tr;
  const converted: ProseMirrorNode[] = [];
  if (target.isTextblock) {
    for (const child of node.content.content) {
      const block = isBlockList(child)
        ? child
        : convertText(child, target, attrs);
      if (!block) return null;
      converted.push(block);
    }
    if (converted.every(isBlockList)) return null;
  } else if (listTypes.has(type)) {
    const itemType =
      state.schema.nodes[type === "task_list" ? "task_item" : "list_item"];
    converted.push(
      target.createChecked(
        attrs,
        itemType.createChecked(node.attrs, node.content),
      ),
    );
  } else if (textWrappers.has(type)) {
    converted.push(target.createChecked(attrs, node.content));
  } else {
    return null;
  }
  const tr = state.tr;
  return replaceListItem(tr, item, Fragment.fromArray(converted)) === null
    ? null
    : tr;
}

export function replaceListItem(
  tr: Transaction,
  { at, parent, index }: NonNullable<ReturnType<typeof listItemAt>>,
  blocks: Fragment,
): number | null {
  // Split around the converted item to preserve document order and numbering.
  const children = parent.content.content;
  const leading = index
    ? parent.copy(Fragment.fromArray(children.slice(0, index)))
    : null;
  let replacement = Fragment.from(leading).append(blocks);
  if (index + 1 < children.length) {
    const tailAttrs =
      parent.type.name === "ordered_list"
        ? { ...parent.attrs, order: Number(parent.attrs.order) + index + 1 }
        : parent.attrs;
    replacement = replacement.append(
      Fragment.from(
        parent.type.createChecked(tailAttrs, children.slice(index + 1)),
      ),
    );
  }
  const before = at.before();
  const outside = tr.doc.resolve(before);
  if (
    !outside.parent.canReplace(
      outside.index(),
      outside.index() + 1,
      replacement,
    )
  )
    return null;
  tr.step(
    new ReplaceStep(
      before,
      before + parent.nodeSize,
      new Slice(replacement, 0, 0),
    ),
  );
  return before + (leading?.nodeSize ?? 0);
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
