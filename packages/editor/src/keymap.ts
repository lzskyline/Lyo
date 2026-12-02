import type { Node as ProseMirrorNode } from "prosemirror-model";
import { type EditorState, Plugin, type Transaction } from "prosemirror-state";
import fixtureTextSource from "../../../fixtures/editor/keymatrix.yaml?raw";
import { editorSchema } from "./schema";

export type EditorKey =
  | "Enter"
  | "Shift-Enter"
  | "Backspace"
  | "Tab"
  | "Shift-Tab";
export type KeyMatrixExpected = {
  block?: string;
  nextBlock?: string;
  contains?: string[];
  listExit?: boolean;
  indent?: number;
};
export type KeyMatrixCase = {
  id: string;
  key: EditorKey;
  block: string;
  position: "start" | "middle" | "end" | "empty";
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
        else if (field === "listExit") parsed.listExit = Boolean(scalar);
        else if (field === "indent") parsed.indent = Number(scalar);
      }
      current.expected = parsed;
    } else if (["key", "block", "position"].includes(key))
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
          content: [paragraph],
        },
      ],
    });
  return editorSchema.nodeFromJSON({ type: "doc", content: [paragraph] });
}

export function readKeyMatrix(): KeyMatrixCase[] {
  return parseFixture(fixtureText()).map((fixture) => ({
    ...fixture,
    doc: caseDocument(fixture.block, fixture.position),
  }));
}

function ancestorDepth(
  state: EditorState,
  names: string[],
): number | undefined {
  const $from = state.selection.$from;
  for (let depth = $from.depth; depth > 0; depth -= 1)
    if (names.includes($from.node(depth).type.name)) return depth;
  return undefined;
}

function selectionParent(state: EditorState): {
  name: string;
  depth: number;
  start: number;
  end: number;
} {
  const $from = state.selection.$from;
  return {
    name: $from.parent.type.name,
    depth: $from.depth,
    start: $from.start($from.depth),
    end: $from.end($from.depth),
  };
}

function liftCurrentBlock(state: EditorState, tr: Transaction): boolean {
  const names = ["list_item", "task_item", "blockquote", "callout", "toggle"];
  const $from = state.selection.$from;
  const itemDepth = ancestorDepth(state, ["list_item", "task_item"]);
  if (itemDepth !== undefined) {
    const listDepth = itemDepth - 1;
    const list = $from.node(listDepth);
    const item = $from.node(itemDepth);
    const listPos = $from.before(listDepth);
    if (list.childCount === 1) {
      tr.replaceWith(
        listPos,
        listPos + list.nodeSize,
        item.firstChild ?? state.schema.nodes.paragraph.create(),
      );
      return true;
    }
    const remaining = list.content.content.filter(
      (candidate) => candidate !== item,
    );
    tr.replaceWith(
      listPos,
      listPos + list.nodeSize,
      list.type.create(list.attrs, remaining),
    );
    tr.insert(
      listPos + list.type.create(list.attrs, remaining).nodeSize,
      item.firstChild ?? state.schema.nodes.paragraph.create(),
    );
    return true;
  }
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if (!names.includes($from.node(depth).type.name)) continue;
    const wrapper = $from.node(depth);
    const wrapperPos = $from.before(depth);
    tr.replaceWith(
      wrapperPos,
      wrapperPos + wrapper.nodeSize,
      wrapper.firstChild ?? state.schema.nodes.paragraph.create(),
    );
    return true;
  }
  return false;
}

function applyEnter(state: EditorState, tr: Transaction): boolean {
  const parent = selectionParent(state);
  if (parent.name === "code_block") {
    tr.insertText("\n");
    return true;
  }
  const listDepth = ancestorDepth(state, ["list_item", "task_item"]);
  if (listDepth !== undefined) {
    const item = state.selection.$from.node(listDepth);
    if (item.textContent.length === 0) return liftCurrentBlock(state, tr);
    tr.split(state.selection.from, 2);
    return true;
  }
  if (["paragraph", "heading"].includes(parent.name)) {
    tr.split(state.selection.from);
    if (parent.name === "heading") {
      let secondHeadingPosition: number | undefined;
      let seenHeading = false;
      tr.doc.forEach((node, position) => {
        if (node.type.name !== "heading") return;
        if (seenHeading) secondHeadingPosition = position;
        seenHeading = true;
      });
      if (secondHeadingPosition !== undefined)
        tr.setNodeMarkup(
          secondHeadingPosition,
          state.schema.nodes.paragraph,
          {},
        );
    }
    return true;
  }
  if (["blockquote", "callout", "toggle"].includes(parent.name)) {
    tr.split(state.selection.from);
    return true;
  }
  return false;
}

function applySoftBreak(state: EditorState, tr: Transaction): boolean {
  const hardBreak = state.schema.nodes.hard_break;
  if (!hardBreak) return false;
  tr.replaceSelectionWith(hardBreak.create());
  return true;
}

function applyBackspace(state: EditorState, tr: Transaction): boolean {
  const parent = selectionParent(state);
  const { $from } = state.selection;
  if ($from.parentOffset !== 0) return false;
  if (parent.name === "heading") {
    tr.setNodeMarkup($from.before(), state.schema.nodes.paragraph, {});
    return true;
  }
  if (
    ["list_item", "task_item", "blockquote", "callout", "toggle"].includes(
      parent.name,
    ) ||
    ancestorDepth(state, [
      "list_item",
      "task_item",
      "blockquote",
      "callout",
      "toggle",
    ]) !== undefined
  )
    return liftCurrentBlock(state, tr);
  if (parent.name === "paragraph" && $from.nodeBefore) {
    tr.join($from.pos);
    return true;
  }
  return parent.name === "paragraph";
}

function listIndent(
  state: EditorState,
  tr: Transaction,
  reverse: boolean,
): boolean {
  const itemDepth = ancestorDepth(state, ["list_item", "task_item"]);
  if (itemDepth === undefined) return false;
  const listDepth = itemDepth - 1;
  const $from = state.selection.$from;
  const list = $from.node(listDepth);
  const item = $from.node(itemDepth);
  const index = list.content.content.indexOf(item);
  if (index < 0) return false;
  const listPos = $from.before(listDepth);
  const listItems = list.content.content.slice();
  if (!reverse) {
    const previous = listItems[index - 1];
    if (!previous) return true;
    const nested = list.type.create(list.attrs, [item]);
    const previousContent = previous.content.content.slice();
    const last = previousContent[previousContent.length - 1];
    previousContent.push(
      last?.type === list.type
        ? list.type.create(last.attrs, [...last.content.content, item])
        : nested,
    );
    listItems[index - 1] = previous.type.create(
      previous.attrs,
      previousContent,
    );
    listItems.splice(index, 1);
  } else {
    const outerList = $from.node(listDepth - 2);
    const outerItem = $from.node(listDepth - 1);
    const outerIndex = outerList.content.content.indexOf(outerItem);
    if (outerIndex < 0) return true;
    const outerItems = outerList.content.content.slice();
    const nestedItems = listItems.filter((candidate) => candidate !== item);
    outerItems[outerIndex] = outerItem.type.create(outerItem.attrs, [
      ...outerItem.content.content,
      ...nestedItems,
    ]);
    const outerPos = $from.before(listDepth - 2);
    tr.replaceWith(
      outerPos,
      outerPos + outerList.nodeSize,
      outerList.type.create(outerList.attrs, outerItems),
    );
    return true;
  }
  tr.replaceWith(
    listPos,
    listPos + list.nodeSize,
    list.type.create(list.attrs, listItems),
  );
  return true;
}

function applyTab(
  state: EditorState,
  tr: Transaction,
  reverse: boolean,
): boolean {
  const parent = selectionParent(state);
  if (parent.name === "code_block") {
    if (
      reverse &&
      state.selection.from >= 2 &&
      state.doc.textBetween(
        state.selection.from - 2,
        state.selection.from,
        "",
        "",
      ) === "  "
    )
      tr.delete(state.selection.from - 2, state.selection.from);
    else if (!reverse) tr.insertText("  ");
    return true;
  }
  if (ancestorDepth(state, ["list_item", "task_item"]) !== undefined)
    return listIndent(state, tr, reverse);
  tr.insertText(reverse ? "" : "\t");
  return true;
}

export function runKeyAction(
  key: string,
  state: EditorState,
  onTransaction?: (transaction: Transaction) => void,
): boolean {
  const tr = state.tr;
  let handled = false;
  if (key === "Enter") handled = applyEnter(state, tr);
  else if (key === "Shift-Enter") handled = applySoftBreak(state, tr);
  else if (key === "Backspace") handled = applyBackspace(state, tr);
  else if (key === "Tab") handled = applyTab(state, tr, false);
  else if (key === "Shift-Tab") handled = applyTab(state, tr, true);
  if (handled && tr.docChanged) onTransaction?.(tr);
  return handled;
}

export function createEditorKeymap(): Plugin {
  return new Plugin({
    props: {
      handleKeyDown(view, event) {
        const key = event.shiftKey ? `Shift-${event.key}` : event.key;
        const handled = runKeyAction(key, view.state, (tr) =>
          view.dispatch(tr),
        );
        if (handled) event.preventDefault();
        return handled;
      },
    },
  });
}

export const createKeymap = createEditorKeymap;
export const editorKeymap = createEditorKeymap;
