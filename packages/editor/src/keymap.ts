import { GapCursor } from "prosemirror-gapcursor";
import {
  Fragment,
  type Node as ProseMirrorNode,
  type ResolvedPos,
  Slice,
} from "prosemirror-model";
import {
  AllSelection,
  type EditorState,
  NodeSelection,
  Plugin,
  Selection,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { canSplit, ReplaceStep } from "prosemirror-transform";
import fixtureTextSource from "../../../tests/fixtures/editor/keymatrix.yaml?raw";
import { moveBlockTransaction } from "./blockActions";
import {
  applyMarkdownBlockOnEnter,
  type ImeInputRuleGuard,
  isAndroidEditor,
  undoMarkdownInput,
} from "./inputRules";
import { editorSchema } from "./schema";
import { adjacentBlockSelection, returnToToggleSummary } from "./toggleView";

export type EditorKey =
  | "Enter"
  | "Shift-Enter"
  | "Backspace"
  | "Delete"
  | "Home"
  | "End"
  | "Tab"
  | "Shift-Tab"
  | "Mod-Enter"
  | "ArrowDown"
  | "ArrowUp";
export type KeyMatrixExpected = {
  block?: string;
  nextBlock?: string;
  sibling?: string;
  childCount?: number;
  text?: string;
  contains?: string[];
  listExit?: boolean;
  indent?: number;
  changed?: boolean;
  focus?: "summary" | "body";
};
export type KeyMatrixCase = {
  id: string;
  key: EditorKey;
  block: string;
  position: "start" | "middle" | "end" | "empty" | "selected";
  previous?: string;
  expected: KeyMatrixExpected;
  doc: ProseMirrorNode;
};
type FixtureCase = Omit<KeyMatrixCase, "doc">;

function parseScalar(value: string): string | number | boolean {
  const trimmed = value.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  return trimmed.replace(/^['"]|['"]$/g, "");
}

function parseFixture(source: string): FixtureCase[] {
  const result: FixtureCase[] = [];
  let current: Partial<FixtureCase> | undefined;
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("- id:")) {
      if (
        current?.id &&
        current.key &&
        current.block &&
        current.position &&
        current.expected
      )
        result.push(current as FixtureCase);
      current = { id: String(parseScalar(line.slice(5))), expected: {} };
      continue;
    }
    if (!current) continue;
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (key === "expected") {
      const parsed: KeyMatrixExpected = {};
      const objectText = value.replace(/^\{|\}$/g, "").trim();
      for (const pair of objectText.split(",")) {
        const at = pair.indexOf(":");
        if (at < 0) continue;
        const field = pair.slice(0, at).trim();
        const raw = pair.slice(at + 1).trim();
        const scalar = parseScalar(raw);
        if (field === "contains")
          parsed.contains = raw
            .replace(/^\[|\]$/g, "")
            .split(/\s*,\s*/)
            .filter(Boolean)
            .map((item) => item.replace(/^['"]|['"]$/g, ""));
        else if (field === "block") parsed.block = String(scalar);
        else if (field === "nextBlock") parsed.nextBlock = String(scalar);
        else if (field === "sibling") parsed.sibling = String(scalar);
        else if (field === "childCount") parsed.childCount = Number(scalar);
        else if (field === "text") parsed.text = String(scalar);
        else if (field === "listExit") parsed.listExit = Boolean(scalar);
        else if (field === "indent") parsed.indent = Number(scalar);
        else if (field === "changed") parsed.changed = Boolean(scalar);
        else if (
          field === "focus" &&
          (scalar === "summary" || scalar === "body")
        )
          parsed.focus = scalar;
      }
      current.expected = parsed;
    } else if (["key", "block", "position", "previous"].includes(key))
      (current as Record<string, unknown>)[key] = parseScalar(value);
  }
  if (
    current?.id &&
    current.key &&
    current.block &&
    current.position &&
    current.expected
  )
    result.push(current as FixtureCase);
  return result;
}

function fixtureText(): string {
  return fixtureTextSource;
}

function caseDocument(
  block: string,
  position: FixtureCase["position"],
  previous?: string,
): ProseMirrorNode {
  const paragraph = {
    type: "paragraph",
    content:
      position === "empty" ? undefined : [{ type: "text", text: "内容" }],
  };
  if (block === "heading")
    return editorSchema.nodeFromJSON({
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 1 }, content: paragraph.content },
      ],
    });
  if (block === "code_block")
    return editorSchema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "code_block",
          attrs: { language: "text" },
          content: paragraph.content,
        },
      ],
    });
  if (block === "bullet_list" || block === "ordered_list")
    return editorSchema.nodeFromJSON({
      type: "doc",
      content: [
        { type: block, content: [{ type: "list_item", content: [paragraph] }] },
      ],
    });
  if (block === "task_list")
    return editorSchema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "task_list",
          content: [{ type: "task_item", content: [paragraph] }],
        },
      ],
    });
  if (["blockquote", "callout", "toggle"].includes(block))
    return editorSchema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: block,
          attrs:
            block === "callout"
              ? { tone: "default" }
              : block === "toggle"
                ? { open: true }
                : undefined,
          content: previous
            ? [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: previous }],
                },
                paragraph,
              ]
            : [paragraph],
        },
      ],
    });
  return editorSchema.nodeFromJSON({ type: "doc", content: [paragraph] });
}

export function readKeyMatrix(): KeyMatrixCase[] {
  return parseFixture(fixtureText()).map((fixture) => ({
    ...fixture,
    doc: caseDocument(fixture.block, fixture.position, fixture.previous),
  }));
}

const containers = ["blockquote", "callout", "toggle"];
const listItemNames = ["list_item", "task_item"];
const lists = ["bullet_list", "ordered_list", "task_list"];
const tableCells = ["table_cell", "table_header"];

function ancestorDepth(
  state: EditorState,
  names: string[],
  fromDepth = state.selection.$from.depth,
): number | undefined {
  const { $from } = state.selection;
  for (let depth = fromDepth; depth > 0; depth -= 1)
    if (names.includes($from.node(depth).type.name)) return depth;
  return undefined;
}

function replaceBlocks(
  tr: Transaction,
  $start: ResolvedPos,
  count: number,
  content: Fragment,
): boolean {
  const index = $start.index();
  if (!$start.parent.canReplace(index, index + count, content)) return false;
  const end = $start.posAtIndex(index + count);
  return !tr.maybeStep(
    new ReplaceStep($start.pos, end, new Slice(content, 0, 0)),
  ).failed;
}

function childBlocks(
  node: ProseMirrorNode,
  start: number,
  end?: number,
): Fragment {
  return Fragment.fromArray(node.content.content.slice(start, end));
}

function listSlice(
  list: ProseMirrorNode,
  start: number,
  end: number,
): ProseMirrorNode | null {
  if (start === end) return null;
  const content = childBlocks(list, start, end);
  return list.type.name === "ordered_list" && start > 0
    ? list.type.create(
        { ...list.attrs, order: list.attrs.order + start },
        content,
      )
    : list.copy(content);
}

function liftCurrentBlock(
  state: EditorState,
  tr: Transaction,
  itemDepth: number,
): boolean {
  const { $from } = state.selection;
  const listDepth = itemDepth - 1;
  const list = $from.node(listDepth);
  const item = $from.node(itemDepth);
  const listPos = $from.before(listDepth);
  const index = $from.index(listDepth);
  const leading = listSlice(list, 0, index);
  const trailing = listSlice(list, index + 1, list.childCount);
  const replacement = Fragment.from(leading)
    .append(item.content)
    .append(Fragment.from(trailing));
  if (!replaceBlocks(tr, tr.doc.resolve(listPos), 1, replacement)) return false;
  const cursor =
    listPos + (leading?.nodeSize ?? 0) + $from.pos - $from.start(itemDepth);
  tr.setSelection(TextSelection.create(tr.doc, cursor));
  return true;
}

function promoteEmptyListItem(
  state: EditorState,
  tr: Transaction,
  itemDepth: number,
  outerItemDepth: number,
): boolean {
  const outerItem = state.selection.$from.node(outerItemDepth);
  const item = outerItem.type.create(
    null,
    state.schema.nodes.paragraph.create(),
  );
  return promoteListItem(state, tr, itemDepth, outerItemDepth, item, 2);
}

function promoteListItem(
  state: EditorState,
  tr: Transaction,
  itemDepth: number,
  outerItemDepth: number,
  item: ProseMirrorNode,
  cursorOffset: number,
): boolean {
  const { $from } = state.selection;
  const listDepth = itemDepth - 1;
  const list = $from.node(listDepth);
  const index = $from.index(listDepth);
  const trailing = listSlice(list, index + 1, list.childCount);

  // Following siblings stay nested under the promoted item, as with liftListItem.
  const promoted = item.copy(item.content.append(Fragment.from(trailing)));

  let retained = listSlice(list, 0, index);
  for (let depth = listDepth - 1; depth >= outerItemDepth; depth -= 1) {
    const parent = $from.node(depth);
    const childIndex = $from.index(depth);
    const content = childBlocks(parent, 0, childIndex)
      .append(Fragment.from(retained))
      .append(childBlocks(parent, childIndex + 1));
    // An intervening block (such as a toggle) can require a body after the lift.
    retained = parent.type.createAndFill(parent.attrs, content, parent.marks);
    if (!retained) return false;
  }
  if (!retained) return false;
  const pos = $from.before(outerItemDepth);
  const replacement = Fragment.fromArray([retained, promoted]);
  if (!replaceBlocks(tr, tr.doc.resolve(pos), 1, replacement)) return false;
  tr.setSelection(
    TextSelection.create(tr.doc, pos + retained.nodeSize + cursorOffset),
  );
  return true;
}

function exitEmptyContainer(tr: Transaction, $from: ResolvedPos): boolean {
  const depth = $from.depth - 1;
  const wrapper = $from.node(depth);
  const index = $from.index(depth);
  const isToggle = wrapper.type.name === "toggle";
  if (isToggle && index !== wrapper.childCount - 1) return false;

  const before = childBlocks(wrapper, 0, index);
  const after = childBlocks(wrapper, index + 1);
  const leading = before.size
    ? wrapper.copy(before)
    : isToggle
      ? wrapper
      : null;
  const trailing = after.size ? wrapper.copy(after) : null;
  const pos = $from.before(depth);
  const replacement = Fragment.from(leading)
    .append(Fragment.from($from.parent))
    .append(Fragment.from(trailing));
  if (!replaceBlocks(tr, tr.doc.resolve(pos), 1, replacement)) return false;
  tr.setSelection(
    TextSelection.create(tr.doc, pos + (leading?.nodeSize ?? 0) + 1),
  );
  return true;
}

const exitAtoms = new Set(["diagram", "file_attachment", "horizontal_rule"]);

function insertParagraph(tr: Transaction, pos: number): boolean {
  const $pos = tr.doc.resolve(pos);
  const paragraph = tr.doc.type.schema.nodes.paragraph;
  if (!$pos.parent.canReplaceWith($pos.index(), $pos.index(), paragraph))
    return false;
  tr.insert(pos, paragraph.create());
  tr.setSelection(TextSelection.create(tr.doc, pos + 1)).scrollIntoView();
  return true;
}

function insertParagraphAfter(tr: Transaction): boolean {
  const { selection } = tr;
  return insertParagraph(
    tr,
    selection instanceof NodeSelection ? selection.to : selection.$from.after(),
  );
}

function moveVerticallyFromCode(tr: Transaction, key: string): boolean {
  const { empty, $from } = tr.selection;
  if (!empty || !$from.parent.type.spec.code) return false;
  const text = $from.parent.textContent;
  if (key === "ArrowUp") {
    if (text.slice(0, $from.parentOffset).includes("\n")) return false;
    const before = tr.doc.resolve($from.before());
    const selection = adjacentBlockSelection(before, -1);
    if (!selection) return insertParagraph(tr, before.pos);
    tr.setSelection(selection).scrollIntoView();
    return true;
  }
  if (text.includes("\n", $from.parentOffset)) return false;
  const after = tr.doc.resolve($from.after());
  const selection = adjacentBlockSelection(after, 1);
  if (!selection) return insertParagraphAfter(tr);
  tr.setSelection(selection).scrollIntoView();
  return true;
}

function moveAfterBlock(
  state: EditorState,
  tr: Transaction,
  key: string,
): boolean {
  const { selection } = state;
  const { $from } = selection;
  if ((key === "ArrowDown" || key === "ArrowUp") && $from.parent.type.spec.code)
    return moveVerticallyFromCode(tr, key);
  if (key === "ArrowUp") return false;
  if (selection instanceof NodeSelection) {
    if (key !== "ArrowDown" || !exitAtoms.has(selection.node.type.name))
      return false;
  } else if (
    !selection.empty ||
    !$from.parent.type.spec.code ||
    $from.parentOffset !== $from.parent.content.size
  )
    return false;

  const boundary =
    selection instanceof NodeSelection ? selection.to : $from.after();
  const $boundary = state.doc.resolve(boundary);
  const next = Selection.findFrom($boundary, 1);
  if (next) tr.setSelection(next);
  else {
    // A wrapper may end immediately after its last code block. Use the
    // outer document edge so the next typed paragraph lands outside it.
    tr.setSelection(new GapCursor(state.doc.resolve(state.doc.content.size)));
  }
  tr.scrollIntoView();
  return true;
}

function applyCodeEnter(state: EditorState, tr: Transaction): boolean {
  const { $from } = state.selection;
  const { textContent } = $from.parent;
  const before = textContent.slice(0, $from.parentOffset);
  const line = textContent.slice(before.lastIndexOf("\n") + 1);
  const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
  tr.insertText(`\n${indent}`);
  return true;
}

function applyEnter(state: EditorState, tr: Transaction): boolean {
  const { $from } = state.selection;
  const { paragraph, heading, task_item } = state.schema.nodes;
  if (
    state.selection instanceof NodeSelection &&
    exitAtoms.has(state.selection.node.type.name)
  )
    return insertParagraphAfter(tr);
  if (state.selection instanceof GapCursor) {
    if (!replaceBlocks(tr, $from, 0, Fragment.from(paragraph.create())))
      return false;
    tr.setSelection(
      TextSelection.create(tr.doc, $from.pos + 1),
    ).scrollIntoView();
    return true;
  }
  if ($from.parent.type.spec.code) return applyCodeEnter(state, tr);
  if (applyMarkdownBlockOnEnter(state, tr)) return true;

  const parentDepth = $from.depth - 1;
  const parent = $from.depth > 0 ? $from.node(parentDepth) : undefined;
  if (
    state.selection.empty &&
    $from.parent.type === paragraph &&
    !$from.parent.content.size &&
    parent &&
    containers.includes(parent.type.name) &&
    exitEmptyContainer(tr, $from)
  )
    return true;

  if (parent && listItemNames.includes(parent.type.name)) {
    if (
      state.selection.empty &&
      $from.parent.isTextblock &&
      parent.childCount === 1 &&
      !$from.parent.content.size
    ) {
      const outerItemDepth = ancestorDepth(
        state,
        listItemNames,
        parentDepth - 2,
      );
      return outerItemDepth === undefined
        ? liftCurrentBlock(state, tr, parentDepth)
        : promoteEmptyListItem(state, tr, parentDepth, outerItemDepth);
    }
    const typesAfter = [
      parent.type === task_item
        ? { type: task_item, attrs: { checked: false } }
        : null,
      $from.parent.type === heading ? { type: paragraph } : null,
    ];
    tr.deleteSelection();
    if (!canSplit(tr.doc, tr.selection.from, 2, typesAfter)) return false;
    tr.split(tr.selection.from, 2, typesAfter);
    return true;
  }

  if ($from.parent.type !== paragraph && $from.parent.type !== heading)
    return false;
  tr.deleteSelection();
  const isHeading = tr.selection.$from.parent.type === heading;
  const typesAfter = isHeading ? [{ type: paragraph }] : undefined;
  if (!canSplit(tr.doc, tr.selection.from, 1, typesAfter)) return false;
  tr.split(tr.selection.from, 1, typesAfter);
  return true;
}

function applySoftBreak(state: EditorState, tr: Transaction): boolean {
  if (state.selection.$from.parent.type.spec.code)
    return applyCodeEnter(state, tr);
  const hardBreak = state.schema.nodes.hard_break;
  if (!hardBreak) return false;
  tr.replaceSelectionWith(hardBreak.create());
  return true;
}

function lastTextblockEnd(
  node: ProseMirrorNode,
  end: number,
): number | undefined {
  if (node.isTextblock) return end - 1;
  if (node.isAtom) return undefined;
  let childEnd = end - 1;
  for (let index = node.childCount - 1; index >= 0; index -= 1) {
    const child = node.child(index);
    const found = lastTextblockEnd(child, childEnd);
    if (found !== undefined) return found;
    childEnd -= child.nodeSize;
  }
  return undefined;
}

function backspaceAtBlockStart(tr: Transaction, $from: ResolvedPos): boolean {
  const current = $from.parent;
  const $boundary = tr.doc.resolve($from.before());
  const previous = $boundary.nodeBefore;
  if (!previous) return true;
  if (previous.isAtom) {
    if (!current.content.size) replaceBlocks(tr, $boundary, 1, Fragment.empty);
    if (NodeSelection.isSelectable(previous)) {
      tr.setSelection(
        NodeSelection.create(tr.doc, $boundary.pos - previous.nodeSize),
      );
    }
    return true;
  }

  let end: number | undefined;
  if (
    previous.isTextblock ||
    containers.includes(previous.type.name) ||
    lists.includes(previous.type.name)
  ) {
    end = lastTextblockEnd(previous, $boundary.pos);
  } else if (
    $from.depth === 1 &&
    previous.type.name === "table" &&
    !current.content.size
  ) {
    const lastCell = previous.lastChild?.lastChild;
    if (lastCell) end = lastTextblockEnd(lastCell, $boundary.pos - 2);
  }
  if (end === undefined) return true;

  const $end = tr.doc.resolve(end);
  // Keep all inline nodes and marks. Incompatible textblocks are a no-op.
  if (!$end.parent.canReplace($end.index(), $end.index(), current.content))
    return true;
  if (!replaceBlocks(tr, $boundary, 1, Fragment.empty)) return true;
  if (current.content.size)
    tr.step(new ReplaceStep(end, end, new Slice(current.content, 0, 0)));
  tr.setSelection(TextSelection.create(tr.doc, end));
  return true;
}

function backspaceAtFirstChild(tr: Transaction, $from: ResolvedPos): boolean {
  const depth = $from.depth - 1;
  const wrapper = $from.node(depth);
  const rest = childBlocks(wrapper, 1);
  const replacement = Fragment.fromArray(
    rest.size ? [$from.parent, wrapper.copy(rest)] : [$from.parent],
  );
  const pos = $from.before(depth);
  if (!replaceBlocks(tr, tr.doc.resolve(pos), 1, replacement)) return true;
  tr.setSelection(TextSelection.create(tr.doc, pos + 1));
  return true;
}

function deleteSelectedBlock(state: EditorState, tr: Transaction): boolean {
  const { selection } = state;
  if (
    !(selection instanceof NodeSelection) ||
    !selection.node.isBlock ||
    (!selection.node.isAtom && selection.node.type.name !== "toggle")
  )
    return false;
  const { $from } = selection;
  const index = $from.index();
  const replacement = $from.parent.canReplace(index, index + 1)
    ? Fragment.empty
    : Fragment.from(state.schema.nodes.paragraph.create());
  if (replaceBlocks(tr, $from, 1, replacement))
    tr.setSelection(Selection.near(tr.doc.resolve($from.pos)));
  return true;
}

function applyBackspace(state: EditorState, tr: Transaction): boolean {
  const { $from } = state.selection;
  if (!$from.parent.isTextblock || $from.parentOffset !== 0) return false;
  const { heading, paragraph } = state.schema.nodes;
  if ($from.parent.type === heading) {
    tr.setNodeMarkup($from.before(), paragraph);
    return true;
  }

  const parentDepth = $from.depth - 1;
  const parent = $from.node(parentDepth).type.name;
  if (
    containers.includes(parent) ||
    listItemNames.includes(parent) ||
    tableCells.includes(parent)
  ) {
    if ($from.index(parentDepth) > 0) return backspaceAtBlockStart(tr, $from);
    if (parent === "toggle" || tableCells.includes(parent)) return true;
    if (listItemNames.includes(parent))
      return liftCurrentBlock(state, tr, parentDepth);
    return backspaceAtFirstChild(tr, $from);
  }

  if ($from.parent.type.spec.code && !$from.parent.content.size) {
    tr.setNodeMarkup($from.before(), paragraph);
    return true;
  }
  if ($from.parent.type !== paragraph) return false;
  return $from.depth !== 1 || backspaceAtBlockStart(tr, $from);
}

function listIndent(
  state: EditorState,
  tr: Transaction,
  itemDepth: number,
  reverse: boolean,
): boolean {
  const listDepth = itemDepth - 1;
  const $from = state.selection.$from;
  const list = $from.node(listDepth);
  const item = $from.node(itemDepth);
  const index = $from.index(listDepth);
  const offset = $from.pos - $from.before(itemDepth);
  if (reverse) {
    const outerItemDepth = ancestorDepth(state, listItemNames, listDepth - 1);
    // Keep table cells intact when a list item contains a table of its own.
    const cellDepth = ancestorDepth(state, tableCells, listDepth - 1) ?? 0;
    if (outerItemDepth === undefined || cellDepth > outerItemDepth) {
      if (!liftCurrentBlock(state, tr, itemDepth)) return false;
      if ($from.depth === itemDepth + 1 && $from.parent.type.name === "heading")
        tr.setNodeMarkup(
          tr.selection.$from.before(),
          state.schema.nodes.paragraph,
        );
      return true;
    }
    const outerItemType = $from.node(outerItemDepth).type;
    const promoted =
      item.type === outerItemType
        ? item
        : outerItemType.create(null, item.content);
    return promoteListItem(
      state,
      tr,
      itemDepth,
      outerItemDepth,
      promoted,
      offset,
    );
  }

  const listItems = list.content.content.slice();
  const previous = listItems[index - 1];
  if (!previous) return true;
  const previousContent = previous.content.content.slice();
  const last = previous.lastChild;
  const nested = last?.type === list.type ? last : null;
  if (nested) previousContent.pop();
  const nestedItems = nested?.content ?? Fragment.empty;
  const itemPos = $from.before(itemDepth) - (nested ? 2 : 0);
  previousContent.push(
    list.type.create(
      nested?.attrs ?? list.attrs,
      nestedItems.append(Fragment.from(item)),
    ),
  );
  listItems.splice(index - 1, 2, previous.copy(Fragment.from(previousContent)));
  const $list = tr.doc.resolve($from.before(listDepth));
  if (
    !replaceBlocks(
      tr,
      $list,
      1,
      Fragment.from(list.copy(Fragment.from(listItems))),
    )
  )
    return false;
  tr.setSelection(TextSelection.near(tr.doc.resolve(itemPos + offset)));
  return true;
}

function applyTab(
  state: EditorState,
  tr: Transaction,
  reverse: boolean,
): boolean {
  const { $from } = state.selection;
  if (
    !(state.selection instanceof TextSelection) ||
    !$from.sameParent(state.selection.$to)
  )
    return true;
  if ($from.parent.type.spec.code) {
    const { $to } = state.selection;
    const text = $from.parent.textContent;
    let line =
      $from.parentOffset === 0
        ? 0
        : text.lastIndexOf("\n", $from.parentOffset - 1) + 1;
    let first = true;
    while (first || line < $to.parentOffset) {
      first = false;
      const pos = tr.mapping.map($from.start() + line);
      if (reverse) {
        const indent = /^(?: {1,2}|\t)/.exec(text.slice(line))?.[0];
        if (indent) tr.delete(pos, pos + indent.length);
      } else tr.insertText("  ", pos, pos);
      const end = text.indexOf("\n", line);
      if (end === -1) break;
      line = end + 1;
    }
    return true;
  }
  const itemDepth = ancestorDepth(state, listItemNames);
  const cellDepth = ancestorDepth(state, tableCells) ?? 0;
  if (itemDepth !== undefined && itemDepth > cellDepth)
    listIndent(state, tr, itemDepth, reverse);
  return true;
}

export function runKeyAction(
  key: string,
  state: EditorState,
  onTransaction?: (transaction: Transaction) => void,
): boolean {
  if (key === "Mod-Shift-ArrowUp" || key === "Mod-Shift-ArrowDown") {
    const from = state.selection.$from.index(0);
    const to = from + (key === "Mod-Shift-ArrowUp" ? -1 : 1);
    const move = moveBlockTransaction(state, from, to);
    if (move) onTransaction?.(move);
    return true;
  }
  const tr = state.tr;
  let handled = false;
  if (
    key === "Enter" ||
    key === "Shift-Enter" ||
    key === "Backspace" ||
    key === "Delete"
  ) {
    try {
      if (key === "Enter") handled = applyEnter(state, tr);
      else if (key === "Shift-Enter") handled = applySoftBreak(state, tr);
      else if (state.selection instanceof NodeSelection)
        handled = deleteSelectedBlock(state, tr);
      else if (!state.selection.empty) {
        if (
          state.selection instanceof TextSelection ||
          state.selection instanceof AllSelection
        ) {
          tr.deleteSelection();
          handled = true;
        }
      } else if (key === "Backspace") handled = applyBackspace(state, tr);
    } catch {
      // Discard any partial transaction from an inapplicable transform.
      return true;
    }
  } else if (key === "Tab") handled = applyTab(state, tr, false);
  else if (key === "Shift-Tab") handled = applyTab(state, tr, true);
  else if (["Home", "End", "Shift-Home", "Shift-End"].includes(key)) {
    const { $head, $anchor } = state.selection;
    if (!$head.parent.type.spec.code || !$head.sameParent($anchor))
      return false;
    const offset = $head.parentOffset;
    const text = $head.parent.textContent;
    const end = text.indexOf("\n", offset);
    const lineEdge = key.endsWith("Home")
      ? text.slice(0, offset).lastIndexOf("\n") + 1
      : end < 0
        ? text.length
        : end;
    const pos = $head.start() + lineEdge;
    tr.setSelection(
      TextSelection.create(
        tr.doc,
        key.startsWith("Shift-") ? $anchor.pos : pos,
        pos,
      ),
    );
    handled = true;
  } else if (key === "Mod-Enter" && state.selection.$from.parent.type.spec.code)
    handled = insertParagraphAfter(tr);
  else if (key === "ArrowDown" || key === "ArrowUp" || key === "ArrowRight")
    handled = moveAfterBlock(state, tr, key);
  else if (key === "Mod-a" && state.selection.$from.parent.type.spec.code) {
    const { $from } = state.selection;
    tr.setSelection(TextSelection.create(tr.doc, $from.start(), $from.end()));
    handled = true;
  }
  if (handled && (tr.docChanged || tr.selectionSet)) onTransaction?.(tr);
  return handled;
}

export function createEditorKeymap(guard?: ImeInputRuleGuard): Plugin {
  return new Plugin({
    view(view) {
      const keepEditorFocus = (event: KeyboardEvent) => {
        if (
          event.key === "Tab" &&
          !event.defaultPrevented &&
          !event.altKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          view.editable &&
          (event.target === view.dom ||
            (event.target instanceof Element &&
              event.target.matches(
                ".lyo-toggle__summary, .lyo-diagram-block__source",
              )))
        )
          event.preventDefault();
      };
      // ProseMirror skips its keymap during IME and in embedded text fields.
      view.dom.addEventListener("keydown", keepEditorFocus);
      return {
        destroy() {
          view.dom.removeEventListener("keydown", keepEditorFocus);
        },
      };
    },
    props: {
      handleDOMEvents: {
        beforeinput(view, event) {
          if (
            !isAndroidEditor(view) ||
            !view.editable ||
            view.composing ||
            guard?.isComposing() ||
            event.isComposing ||
            !event.cancelable
          )
            return false;
          const key =
            event.inputType === "insertParagraph"
              ? "Enter"
              : event.inputType === "deleteContentBackward"
                ? "Backspace"
                : null;
          if (!key) return false;
          const handled =
            (key === "Backspace" &&
              view.state.selection.empty &&
              (undoMarkdownInput(view) || returnToToggleSummary(view))) ||
            runKeyAction(key, view.state, (tr) =>
              view.dispatch(tr.scrollIntoView()),
            );
          if (handled) event.preventDefault();
          return handled;
        },
      },
      handleKeyDown(view, event) {
        const mod = event.metaKey || event.ctrlKey;
        if (event.key === "Tab" && !mod && !event.altKey && view.editable) {
          if (!view.composing && !event.isComposing && event.keyCode !== 229)
            runKeyAction(
              event.shiftKey ? "Shift-Tab" : "Tab",
              view.state,
              (tr) => view.dispatch(tr.scrollIntoView()),
            );
          return true;
        }
        if (
          view.composing ||
          event.isComposing ||
          event.keyCode === 229 ||
          event.altKey
        )
          return false;
        if (
          mod &&
          event.shiftKey &&
          (event.key === "ArrowUp" || event.key === "ArrowDown")
        ) {
          return (
            view.editable &&
            runKeyAction(
              event.key === "ArrowUp"
                ? "Mod-Shift-ArrowUp"
                : "Mod-Shift-ArrowDown",
              view.state,
              (tr) => view.dispatch(tr.scrollIntoView()),
            )
          );
        }
        if (mod && !["Enter", "a"].includes(event.key)) return false;
        if (!view.editable) return false;
        const { $from } = view.state.selection;
        const key = `${mod ? "Mod-" : ""}${event.shiftKey ? "Shift-" : ""}${event.key}`;
        if (
          key === "Backspace" &&
          view.state.selection.empty &&
          (undoMarkdownInput(view) || returnToToggleSummary(view))
        )
          return true;
        if (
          (key === "ArrowDown" || key === "ArrowUp") &&
          $from.parent.type.spec.code &&
          $from.parent.attrs.wrap
        ) {
          // Wrapped code lines: only leave the block from its visual edge.
          let atEdge = true;
          try {
            atEdge = view.endOfTextblock(key === "ArrowDown" ? "down" : "up");
          } catch {
            atEdge = true;
          }
          if (!atEdge) return false;
        }
        const firstParagraph =
          key === "Backspace" &&
          $from.depth === 1 &&
          $from.index(0) === 0 &&
          $from.parent.type.name === "paragraph";
        let dispatched = false;
        const accepted = runKeyAction(key, view.state, (tr) => {
          dispatched = true;
          view.dispatch(tr.scrollIntoView());
        });
        return (
          dispatched ||
          (accepted &&
            (key === "Backspace"
              ? !firstParagraph
              : $from.parent.type.spec.code === true))
        );
      },
      handleTextInput(view, from, to, text, defaultInput) {
        if (
          view.composing ||
          !view.state.doc.resolve(from).parent.type.spec.code
        )
          return false;
        const replacements: Record<string, string> = {
          "“": '"',
          "”": '"',
          "‘": "'",
          "’": "'",
          "…": "...",
          "—": "--",
        };
        const normalized = text.replace(
          /[“”‘’…—]/g,
          (char) => replacements[char],
        );
        if (normalized === text || defaultInput().getMeta("composition"))
          return false;
        view.dispatch(view.state.tr.insertText(normalized, from, to));
        return true;
      },
    },
  });
}

export const createKeymap = createEditorKeymap;
export const editorKeymap = createEditorKeymap;
