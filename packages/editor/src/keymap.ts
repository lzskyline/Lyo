import { GapCursor } from "prosemirror-gapcursor";
import { Fragment, type Node as ProseMirrorNode } from "prosemirror-model";
import {
  type EditorState,
  NodeSelection,
  Plugin,
  Selection,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { canJoin, canSplit } from "prosemirror-transform";
import fixtureTextSource from "../../../tests/fixtures/editor/keymatrix.yaml?raw";
import { moveBlockTransaction } from "./blockActions";
import { applyMarkdownBlockOnEnter, undoMarkdownInput } from "./inputRules";
import { editorSchema } from "./schema";
import { returnToToggleSummary } from "./toggleView";

export type EditorKey =
  | "Enter"
  | "Shift-Enter"
  | "Backspace"
  | "Tab"
  | "Shift-Tab"
  | "Mod-Enter"
  | "ArrowDown";
export type KeyMatrixExpected = {
  block?: string;
  nextBlock?: string;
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
        else if (field === "changed") parsed.changed = Boolean(scalar);
        else if (
          field === "focus" &&
          (scalar === "summary" || scalar === "body")
        )
          parsed.focus = scalar;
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

function liftCurrentBlock(state: EditorState, tr: Transaction): boolean {
  const { $from } = state.selection;
  const itemDepth = ancestorDepth(state, ["list_item", "task_item"]);
  if (itemDepth !== undefined) {
    const listDepth = itemDepth - 1;
    const list = $from.node(listDepth);
    const item = $from.node(itemDepth);
    const listPos = $from.before(listDepth);
    const index = $from.index(listDepth);
    const before = list.content.content.slice(0, index);
    const after = list.content.content.slice(index + 1);
    const leading = before.length ? list.copy(Fragment.from(before)) : null;
    const trailing = after.length
      ? list.type.create(
          list.type.name === "ordered_list"
            ? { order: list.attrs.order + index + 1 }
            : list.attrs,
          after,
        )
      : null;
    const replacement = [...item.content.content];
    if (leading) replacement.unshift(leading);
    if (trailing) replacement.push(trailing);
    tr.replaceWith(listPos, listPos + list.nodeSize, replacement);
    const cursor =
      listPos + (leading?.nodeSize ?? 0) + $from.pos - $from.start(itemDepth);
    tr.setSelection(TextSelection.near(tr.doc.resolve(cursor), 1));
    return true;
  }

  const depth = ancestorDepth(state, ["blockquote", "callout", "toggle"]);
  if (depth === undefined) return false;
  const wrapper = $from.node(depth);
  const wrapperPos = $from.before(depth);
  tr.replaceWith(wrapperPos, wrapperPos + wrapper.nodeSize, wrapper.content);
  const cursor = wrapperPos + $from.pos - $from.start(depth);
  tr.setSelection(TextSelection.near(tr.doc.resolve(cursor), 1));
  return true;
}

const exitAtoms = new Set(["diagram", "file_attachment", "horizontal_rule"]);

function insertParagraphAfter(state: EditorState, tr: Transaction): boolean {
  const { selection } = tr;
  const pos =
    selection instanceof NodeSelection ? selection.to : selection.$from.after();
  const $pos = tr.doc.resolve(pos);
  const paragraph = state.schema.nodes.paragraph;
  if (!$pos.parent.canReplaceWith($pos.index(), $pos.index(), paragraph))
    return false;
  tr.insert(pos, paragraph.create());
  tr.setSelection(TextSelection.create(tr.doc, pos + 1)).scrollIntoView();
  return true;
}

function moveAfterBlock(
  state: EditorState,
  tr: Transaction,
  key: string,
): boolean {
  const { selection } = state;
  const { $from } = selection;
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
  const { $from, empty } = state.selection;
  const { textContent } = $from.parent;
  const trailing =
    empty && $from.parentOffset === textContent.length
      ? /\n[ \t]*\n[ \t]*$/.exec(textContent)
      : null;
  if (trailing) {
    tr.delete($from.start() + trailing.index, $from.pos);
    return insertParagraphAfter(state, tr);
  }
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
    return insertParagraphAfter(state, tr);
  if (state.selection instanceof GapCursor) {
    const paragraph = state.schema.nodes.paragraph.create();
    tr.insert(state.selection.from, paragraph);
    tr.setSelection(
      TextSelection.create(tr.doc, state.selection.from + 1),
    ).scrollIntoView();
    return true;
  }
  if ($from.parent.type.spec.code) return applyCodeEnter(state, tr);
  if (applyMarkdownBlockOnEnter(state, tr)) return true;

  const listDepth = ancestorDepth(state, ["list_item", "task_item"]);
  if (listDepth !== undefined && $from.depth === listDepth + 1) {
    const item = $from.node(listDepth);
    if (
      state.selection.empty &&
      item.content.size === $from.parent.nodeSize &&
      !$from.parent.content.size
    )
      return liftCurrentBlock(state, tr);
    const typesAfter = [
      item.type === task_item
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

function applyBackspace(state: EditorState, tr: Transaction): boolean {
  const { $from, empty } = state.selection;
  if (!empty || $from.parentOffset !== 0) return false;
  const { heading, paragraph } = state.schema.nodes;
  if ($from.parent.type === heading) {
    tr.setNodeMarkup($from.before(), paragraph);
    return true;
  }
  if ($from.parent.type.spec.code && !$from.parent.content.size) {
    tr.setNodeMarkup($from.before(), paragraph);
    return true;
  }
  if (liftCurrentBlock(state, tr)) return true;
  if ($from.parent.type !== paragraph) return false;
  if ($from.depth === 1 && $from.index(0) > 0) {
    const boundary = $from.before();
    const previous = tr.doc.resolve(boundary).nodeBefore;
    if (previous?.isAtom) tr.delete(boundary - previous.nodeSize, boundary);
    else if (canJoin(tr.doc, boundary)) tr.join(boundary);
  }
  return true;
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
  const offset = $from.pos - $from.before(itemDepth);
  if (reverse) {
    if (listDepth < 3) return true;
    const outerList = $from.node(listDepth - 2);
    const outerItem = $from.node(listDepth - 1);
    if (outerItem.type !== item.type || outerList.type !== list.type)
      return true;

    const outerPos = $from.before(listDepth - 2);
    const outerIndex = $from.index(listDepth - 2);
    const nestedIndex = $from.index(listDepth - 1);
    const before = listItems.slice(0, index);
    const after = listItems.slice(index + 1);
    const outerContent = outerItem.content.content.slice();
    outerContent.splice(
      nestedIndex,
      1,
      ...(before.length ? [list.copy(Fragment.from(before))] : []),
    );
    const parentItem = outerItem.copy(Fragment.from(outerContent));
    const moved = after.length
      ? item.copy(
          item.content.append(Fragment.from(list.copy(Fragment.from(after)))),
        )
      : item;
    const outerItems = outerList.content.content.slice();
    outerItems.splice(outerIndex, 1, parentItem, moved);
    tr.replaceWith(
      outerPos,
      outerPos + outerList.nodeSize,
      outerList.copy(Fragment.from(outerItems)),
    );
    const cursor = $from.before(listDepth - 1) + parentItem.nodeSize + offset;
    tr.setSelection(TextSelection.near(tr.doc.resolve(cursor)));
    return true;
  }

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
  tr.replaceWith(
    listPos,
    listPos + list.nodeSize,
    list.copy(Fragment.from(listItems)),
  );
  tr.setSelection(TextSelection.near(tr.doc.resolve(itemPos + offset)));
  return true;
}

function applyTab(
  state: EditorState,
  tr: Transaction,
  reverse: boolean,
): boolean {
  const { $from } = state.selection;
  if ($from.parent.type.spec.code) {
    const { $to } = state.selection;
    if (!$from.sameParent($to)) return false;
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
  if (key === "Mod-Shift-ArrowUp" || key === "Mod-Shift-ArrowDown") {
    const from = state.selection.$from.index(0);
    const to = from + (key === "Mod-Shift-ArrowUp" ? -1 : 1);
    const move = moveBlockTransaction(state, from, to);
    if (move) onTransaction?.(move);
    return true;
  }
  const tr = state.tr;
  let handled = false;
  if (key === "Enter") handled = applyEnter(state, tr);
  else if (key === "Shift-Enter") handled = applySoftBreak(state, tr);
  else if (key === "Backspace") handled = applyBackspace(state, tr);
  else if (key === "Tab") handled = applyTab(state, tr, false);
  else if (key === "Shift-Tab") handled = applyTab(state, tr, true);
  else if (key === "Mod-Enter" && state.selection.$from.parent.type.spec.code)
    handled = insertParagraphAfter(state, tr);
  else if (key === "ArrowDown" || key === "ArrowRight")
    handled = moveAfterBlock(state, tr, key);
  else if (key === "Mod-a" && state.selection.$from.parent.type.spec.code) {
    const { $from } = state.selection;
    tr.setSelection(TextSelection.create(tr.doc, $from.start(), $from.end()));
    handled = true;
  }
  if (handled && (tr.docChanged || tr.selectionSet)) onTransaction?.(tr);
  return handled;
}

export function createEditorKeymap(): Plugin {
  return new Plugin({
    props: {
      handleKeyDown(view, event) {
        if (
          view.composing ||
          event.isComposing ||
          event.keyCode === 229 ||
          event.altKey
        )
          return false;
        const mod = event.metaKey || event.ctrlKey;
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
        const selection = view.state.selection;
        if (
          view.editable &&
          !mod &&
          !event.shiftKey &&
          (event.key === "Delete" || event.key === "Backspace") &&
          selection instanceof NodeSelection &&
          selection.node.type.name === "toggle"
        ) {
          view.dispatch(view.state.tr.deleteSelection().scrollIntoView());
          return true;
        }
        const key = `${mod ? "Mod-" : ""}${event.shiftKey ? "Shift-" : ""}${event.key}`;
        if (
          key === "Backspace" &&
          (undoMarkdownInput(view) || returnToToggleSummary(view))
        )
          return true;
        let handled = false;
        const accepted = runKeyAction(key, view.state, (tr) => {
          handled = true;
          view.dispatch(tr);
        });
        return (
          handled ||
          (accepted && view.state.selection.$from.parent.type.spec.code)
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
