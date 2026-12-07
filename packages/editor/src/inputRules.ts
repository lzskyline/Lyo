import { loroSyncPluginKey } from "loro-prosemirror";
import type { Node as ProseMirrorNode, Schema } from "prosemirror-model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { ReplaceStep, type Step } from "prosemirror-transform";
import type { EditorView } from "prosemirror-view";
import { editorSchema, parseDocumentJson } from "./schema";

export type MarkdownRule = {
  name: string;
  pattern: RegExp;
  kind: "block" | "inline";
};

const TASK_PREFIX = /^(?:[-*–—][ \u00a0　]+)?\[[ \u00a0　xX]?\][ \u00a0　]/;
const INLINE_RULES = [
  { name: "bold", pattern: /\*\*([^*]+)\*\*$/, mark: "bold" },
  { name: "italic", pattern: /(?:^|[^*])(\*([^*]+)\*)$/, mark: "italic" },
  { name: "strike", pattern: /~~([^~]+)~~$/, mark: "strike" },
  { name: "code", pattern: /`([^`]+)`$/, mark: "code" },
  { name: "link", pattern: /\[([^\]]+)\]\(([^)]+)\)$/, mark: "link" },
  { name: "math", pattern: /\$([^$]+)\$$/, mark: "math_inline" },
];
const BLOCK_RULES: MarkdownRule[] = [
  { name: "heading", pattern: /^#{1,4}[ \u00a0　]$/, kind: "block" },
  { name: "bullet", pattern: /^[-*–—][ \u00a0　]$/, kind: "block" },
  { name: "ordered", pattern: /^\d+\.[ \u00a0　]$/, kind: "block" },
  {
    name: "task",
    pattern: new RegExp(`${TASK_PREFIX.source}$`),
    kind: "block",
  },
  { name: "blockquote", pattern: /^[>》＞][ \u00a0　]$/, kind: "block" },
  { name: "horizontal_rule", pattern: /^---[ \u00a0　]?$/, kind: "block" },
  { name: "fence", pattern: /^```[\w-]*[ \u00a0　]$/, kind: "block" },
  { name: "math_block", pattern: /^\$\$[ \u00a0　]$/, kind: "block" },
];

export function markdownInputRules(): MarkdownRule[] {
  const rules: MarkdownRule[] = [
    ...BLOCK_RULES,
    ...INLINE_RULES.map(({ name, pattern }) => ({
      name,
      pattern,
      kind: "inline" as const,
    })),
  ];
  return rules.map((rule) => ({
    ...rule,
    pattern: new RegExp(rule.pattern.source, rule.pattern.flags),
  }));
}

export class ImeInputRuleGuard {
  private composing = false;
  private pending: Uint8Array[] = [];
  compositionStart(): void {
    this.composing = true;
  }
  queueRemote(update: Uint8Array): void {
    if (this.composing) this.pending.push(update.slice());
  }
  compositionEnd(): Uint8Array[] {
    this.composing = false;
    const updates = this.pending;
    this.pending = [];
    return updates.map((update) => update.slice());
  }
  shouldRun(): boolean {
    return !this.composing;
  }
  isComposing(): boolean {
    return this.composing;
  }
  pendingRemoteCount(): number {
    return this.pending.length;
  }
}

let activeImeGuard: ImeInputRuleGuard | undefined;
export function isImeComposing(): boolean {
  return activeImeGuard?.isComposing() ?? false;
}
export function setActiveImeGuard(guard: ImeInputRuleGuard | undefined): void {
  activeImeGuard = guard;
}

function inlineNode(text: string, schema: Schema): ProseMirrorNode[] {
  const nodes: ProseMirrorNode[] = [];
  let remaining = text;
  const patterns: Array<{
    regex: RegExp;
    mark: string;
    attrs?: Record<string, unknown>;
  }> = [
    { regex: /^\*\*([^*]+)\*\*/, mark: "bold" },
    { regex: /^\*([^*]+)\*/, mark: "italic" },
    { regex: /^~~([^~]+)~~/, mark: "strike" },
    { regex: /^`([^`]+)`/, mark: "code" },
    { regex: /^\[([^\]]+)\]\(([^)]+)\)/, mark: "link" },
    { regex: /^\$([^$]+)\$/, mark: "math_inline" },
  ];
  while (remaining) {
    let matched = false;
    for (const pattern of patterns) {
      const match = pattern.regex.exec(remaining);
      if (!match) continue;
      const markType = schema.marks[pattern.mark];
      if (!markType) continue;
      const attrs =
        pattern.mark === "link"
          ? { href: match[2] }
          : pattern.mark === "math_inline"
            ? { source: match[1] }
            : undefined;
      nodes.push(schema.text(match[1] ?? "", [markType.create(attrs)]));
      remaining = remaining.slice(match[0].length);
      matched = true;
      break;
    }
    if (!matched) {
      const next = remaining.search(/\*\*|\*|~~|`|\[|\$/);
      const length = next < 0 ? remaining.length : Math.max(1, next);
      nodes.push(schema.text(remaining.slice(0, length)));
      remaining = remaining.slice(length);
    }
  }
  return nodes;
}

function paragraph(text: string, schema: Schema): Record<string, unknown> {
  return {
    type: "paragraph",
    content: text
      ? inlineNode(text, schema).map((node) => node.toJSON())
      : undefined,
  };
}

const codeFence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const tableDelimiter = /^:?-+:?$/;

function pipeCells(line: string) {
  const text = line.trim();
  const cells: string[] = [];
  let cell = "";
  let start = 0;
  let hasSeparator = false;
  for (
    let index = text.indexOf("|");
    index >= 0;
    index = text.indexOf("|", start)
  ) {
    let escapeStart = index;
    while (escapeStart > start && text[escapeStart - 1] === "\\") escapeStart--;
    if ((index - escapeStart) % 2) {
      cell += `${text.slice(start, index - 1)}|`;
      start = index + 1;
      continue;
    }
    hasSeparator = true;
    if (index > 0) cells.push((cell + text.slice(start, index)).trim());
    cell = "";
    start = index + 1;
  }
  if (cell || start < text.length)
    cells.push((cell + text.slice(start)).trim());
  return { cells, hasSeparator };
}

function parsePipeTable(lines: string[], start: number, schema: Schema) {
  const headerLine = lines[start] ?? "";
  const delimiterLine = lines[start + 1];
  if (
    !delimiterLine ||
    (!headerLine.includes("|") && !delimiterLine.includes("|"))
  )
    return null;
  const header = pipeCells(headerLine);
  const delimiter = pipeCells(delimiterLine);
  const headers = header.cells;
  if (
    (!header.hasSeparator && !delimiter.hasSeparator) ||
    (!header.hasSeparator && delimiter.cells.length > 1) ||
    (headers.length > 1 && !delimiter.hasSeparator) ||
    !headers.length ||
    headers.every((cell) => tableDelimiter.test(cell)) ||
    !delimiter.cells.length ||
    !delimiter.cells.every((cell) => tableDelimiter.test(cell)) ||
    !schema.nodes.table
  )
    return null;

  const row = (cells: string[], type: "table_header" | "table_cell") => ({
    type: "table_row",
    content: headers.map((_, column) => ({
      type,
      content: [paragraph(cells[column] ?? "", schema)],
    })),
  });
  const rows = [row(headers, "table_header")];
  let end = start + 2;
  for (
    let line = lines[end];
    line?.includes("|") && !codeFence.test(line);
    line = lines[++end]
  ) {
    rows.push(row(pipeCells(line).cells, "table_cell"));
  }
  return { table: { type: "table", content: rows }, end };
}

type ListLine = {
  indent: number;
  kind: "task" | "bullet" | "ordered";
  order: number;
  checked: boolean;
  text: string;
};

const taskMarker = /^\[([ xX]?)\][ \t]+/;

function indentWidth(line: string): number {
  return (/^[ \t]*/.exec(line)?.[0] ?? "").replace(/\t/g, "    ").length;
}

function readListLine(line: string): ListLine | null {
  const raw = /^[ \t]*/.exec(line)?.[0] ?? "";
  const indent = indentWidth(line);
  const rest = line.slice(raw.length);
  const bare = taskMarker.exec(rest);
  if (bare)
    return {
      indent,
      kind: "task",
      order: 1,
      checked: /[xX]/.test(bare[1] ?? ""),
      text: rest.slice(bare[0].length),
    };
  const bullet = /^[-*][ \t]+/.exec(rest);
  if (bullet) {
    const body = rest.slice(bullet[0].length);
    const task = taskMarker.exec(body);
    if (task)
      return {
        indent,
        kind: "task",
        order: 1,
        checked: /[xX]/.test(task[1] ?? ""),
        text: body.slice(task[0].length),
      };
    return { indent, kind: "bullet", order: 1, checked: false, text: body };
  }
  const ordered = /^(\d+)\.[ \t]+/.exec(rest);
  if (ordered)
    return {
      indent,
      kind: "ordered",
      order: Number(ordered[1]) || 1,
      checked: false,
      text: rest.slice(ordered[0].length),
    };
  return null;
}

/**
 * Reads one list level: sibling items share an indent and a kind, deeper lines
 * become nested lists or continuation paragraphs of the item above them.
 */
function parseList(
  lines: string[],
  start: number,
  schema: Schema,
): { node: Record<string, unknown>; end: number } | null {
  const first = readListLine(lines[start] ?? "");
  if (!first) return null;
  const { indent: baseIndent, kind } = first;
  const items: Record<string, unknown>[] = [];
  let index = start;
  while (index < lines.length) {
    const line = readListLine(lines[index] ?? "");
    if (!line || line.indent !== baseIndent || line.kind !== kind) break;
    const content: Record<string, unknown>[] = [paragraph(line.text, schema)];
    index += 1;
    while (index < lines.length) {
      const next = lines[index] ?? "";
      if (!next.trim() || indentWidth(next) <= baseIndent) break;
      const nested = parseList(lines, index, schema);
      if (nested) {
        content.push(nested.node);
        index = nested.end;
        continue;
      }
      content.push(paragraph(next.trim(), schema));
      index += 1;
    }
    items.push(
      kind === "task"
        ? { type: "task_item", attrs: { checked: line.checked }, content }
        : { type: "list_item", content },
    );
  }
  if (!items.length) return null;
  const node =
    kind === "task"
      ? { type: "task_list", content: items }
      : kind === "ordered"
        ? {
            type: "ordered_list",
            attrs: { order: first.order },
            content: items,
          }
        : { type: "bullet_list", content: items };
  return { node, end: index };
}

export function parseMarkdown(
  markdown: string,
  schema: Schema = editorSchema,
): ProseMirrorNode {
  const source = markdown.replace(/\r\n?/g, "\n").trim();
  const lines = source ? source.split("\n") : [""];
  const blocks: Record<string, unknown>[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.trim()) {
      index += 1;
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({
        type: "heading",
        attrs: { level: heading[1]?.length ?? 1 },
        content: inlineNode(heading[2] ?? "", schema).map((node) =>
          node.toJSON(),
        ),
      });
      index += 1;
      continue;
    }
    if (/^---\s*$/.test(line)) {
      blocks.push({ type: "horizontal_rule" });
      index += 1;
      continue;
    }
    const fence = codeFence.exec(line);
    if (fence) {
      const [, marker, info] = fence;
      const language = info.trim() || null;
      const code: string[] = [];
      index += 1;
      while (index < lines.length) {
        const codeLine = lines[index] ?? "";
        index += 1;
        const closing = codeFence.exec(codeLine);
        if (closing?.[1].startsWith(marker) && !closing[2].trim()) break;
        code.push(codeLine);
      }
      const source = code.join("\n");
      if (
        marker.startsWith("`") &&
        /^(mermaid|plantuml)$/i.test(language ?? "")
      ) {
        blocks.push({
          type: "diagram",
          attrs: { engine: language?.toLowerCase(), source },
        });
      } else {
        blocks.push({
          type: "code_block",
          attrs: { language },
          content: source ? [{ type: "text", text: source }] : undefined,
        });
      }
      continue;
    }
    if (/^>\s?/.test(line)) {
      blocks.push({
        type: "blockquote",
        content: [paragraph(line.replace(/^>\s?/, ""), schema)],
      });
      index += 1;
      continue;
    }
    const list = parseList(lines, index, schema);
    if (list) {
      blocks.push(list.node);
      index = list.end;
      continue;
    }
    if (/^\$\$$/.test(line)) {
      index += 1;
      const math: string[] = [];
      while (index < lines.length && !/^\$\$$/.test(lines[index] ?? "")) {
        math.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ type: "math_block", attrs: { source: math.join("\n") } });
      continue;
    }
    const table = parsePipeTable(lines, index, schema);
    if (table) {
      blocks.push(table.table);
      index = table.end;
      continue;
    }
    blocks.push(paragraph(line, schema));
    index += 1;
  }
  return parseDocumentJson(
    { type: "doc", content: blocks.length ? blocks : [paragraph("", schema)] },
    schema,
  );
}

type InputRuleUndo = {
  steps: Step[];
  cursor: number;
  marks: EditorState["storedMarks"];
};
const markdownKey = new PluginKey<InputRuleUndo | null>("lyo-markdown");

export function undoMarkdownInput(view: EditorView): boolean {
  const undo = markdownKey.getState(view.state);
  if (!undo) return false;
  const tr = view.state.tr;
  for (const step of undo.steps) tr.step(step);
  view.dispatch(
    tr
      .setSelection(TextSelection.create(tr.doc, undo.cursor))
      .setStoredMarks(undo.marks),
  );
  return true;
}

function convertInput(tr: Transaction, allowCommittedPrefix = false): boolean {
  const { $from, empty } = tr.selection;
  if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code)
    return false;

  const candidate = tr.doc.textBetween($from.start(), $from.pos, "\0", "\0");
  // An IME may commit a block marker and its body in the same operation.
  const prefix = allowCommittedPrefix
    ? (TASK_PREFIX.exec(candidate)?.[0] ??
      /^(?:#{1,4}|[-*–—]|\d+\.|[>》＞]|```[\w-]*|\$\$)[ \u00a0　]/.exec(
        candidate,
      )?.[0])
    : undefined;
  const blockText = prefix ?? candidate;
  const rule = BLOCK_RULES.find(({ pattern }) => pattern.test(blockText));
  const originalSteps = tr.steps.length;
  const cursor = $from.pos;
  const marks = tr.storedMarks;
  const converted =
    rule &&
    applyBlockRule(
      tr,
      $from.start(),
      $from.start() + blockText.length,
      rule.name,
      blockText,
    );
  if (converted) {
    const committedLength = candidate.length - blockText.length;
    if (committedLength)
      tr.setSelection(
        TextSelection.near(tr.doc.resolve(tr.selection.from + committedLength)),
      );
  } else {
    const inline = INLINE_RULES.find(({ pattern }) => pattern.test(candidate));
    const match = inline?.pattern.exec(candidate);
    if (!inline || !match) return false;
    const full = inline.name === "italic" ? match[1] : match[0];
    const text = inline.name === "italic" ? match[2] : match[1];
    const { schema } = tr.doc.type;
    const mark = schema.marks[inline.mark];
    if (!full || !text || full.includes("\0") || !mark) return false;
    const attrs =
      inline.name === "link"
        ? { href: match[2] }
        : inline.name === "math"
          ? { source: text }
          : undefined;
    const start = $from.pos - full.length;
    const node = schema.text(
      text,
      mark.create(attrs).addToSet(tr.doc.resolve(start).marks()),
    );
    tr.replaceWith(start, $from.pos, node);
    tr.setSelection(TextSelection.create(tr.doc, start + node.nodeSize));
    tr.setStoredMarks([]);
  }
  const steps = tr.steps
    .slice(originalSteps)
    .map((step, index) => step.invert(tr.docs[originalSteps + index]))
    .reverse();
  tr.setMeta(markdownKey, { steps, cursor, marks } satisfies InputRuleUndo);
  return true;
}

function isInlineInsertion(tr: Transaction): boolean {
  if (
    !tr.docChanged ||
    tr.getMeta(markdownKey) ||
    tr.getMeta("uiEvent") ||
    tr.getMeta("paste") ||
    tr.getMeta(loroSyncPluginKey)
  )
    return false;
  const step = tr.steps[0];
  if (
    tr.steps.length !== 1 ||
    !(step instanceof ReplaceStep) ||
    step.slice.openStart ||
    step.slice.openEnd ||
    !step.slice.size ||
    !step.slice.content.content.every((node) => node.isText)
  )
    return false;
  const from = tr.before.resolve(step.from);
  return (
    from.parent.isTextblock &&
    !from.parent.type.spec.code &&
    from.sameParent(tr.before.resolve(step.to)) &&
    tr.selection.empty &&
    tr.selection.from === step.from + step.slice.size
  );
}

export function isAndroidEditor(view: EditorView): boolean {
  return view.dom.ownerDocument.documentElement.dataset.platform === "android";
}

export const androidCompositionSettleMs = 32;

export function createMarkdownInputRulesPlugin(
  schema: Schema = editorSchema,
  guard = new ImeInputRuleGuard(),
): Plugin {
  setActiveImeGuard(guard);
  let view: EditorView | undefined;
  let pendingInput: { committed: boolean } | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let compositionEpoch = 0;
  let composedDoc: ProseMirrorNode | undefined;

  return new Plugin<InputRuleUndo | null>({
    key: markdownKey,
    state: {
      init: () => null,
      apply(tr, previous) {
        return (
          tr.getMeta(markdownKey) ??
          (tr.docChanged || tr.selectionSet ? null : previous)
        );
      },
    },
    view(editor) {
      view = editor;
      return {
        destroy: () => {
          clearTimeout(settleTimer);
          view = undefined;
        },
      };
    },
    appendTransaction(transactions, _oldState, state) {
      const changes = transactions.filter((tr) => tr.docChanged);
      if (!changes.length) return null;
      const [transaction] = changes;
      const composing = !guard.shouldRun() || view?.composing;
      const committed =
        pendingInput?.committed ||
        transaction.getMeta("composition") !== undefined;
      const local = pendingInput || composing || committed;
      pendingInput = undefined;
      composedDoc = undefined;
      if (
        !view?.editable ||
        changes.length !== 1 ||
        !local ||
        !isInlineInsertion(transaction)
      )
        return null;
      if (composing) {
        composedDoc = state.doc;
        return null;
      }
      const tr = state.tr;
      return convertInput(tr, committed) ? tr : null;
    },
    props: {
      handleDOMEvents: {
        beforeinput(_view, event) {
          if (
            event.inputType === "insertText" ||
            event.inputType === "insertReplacementText" ||
            event.inputType === "insertFromComposition"
          ) {
            const input = {
              committed: event.inputType === "insertFromComposition",
            };
            pendingInput = input;
            // MutationObserver can report this input after the browser returns.
            setTimeout(
              () => {
                if (pendingInput === input) pendingInput = undefined;
              },
              input.committed ? androidCompositionSettleMs : 0,
            );
          } else pendingInput = undefined;
          return false;
        },
        compositionstart() {
          compositionEpoch++;
          clearTimeout(settleTimer);
          composedDoc = undefined;
          guard.compositionStart();
          return false;
        },
        compositionend(view) {
          const epoch = compositionEpoch;
          const settle = () => {
            if (
              epoch !== compositionEpoch ||
              view.isDestroyed ||
              view.composing
            )
              return;
            guard.compositionEnd();
            const doc = composedDoc;
            composedDoc = undefined;
            if (!view.editable || !doc || view.state.doc !== doc) return;
            const tr = view.state.tr;
            if (convertInput(tr, true)) view.dispatch(tr);
          };
          // Chromium can deliver the final mutation on a separate task after
          // compositionend. Desktop can inspect the observer microtask directly.
          if (isAndroidEditor(view)) {
            clearTimeout(settleTimer);
            settleTimer = setTimeout(settle, androidCompositionSettleMs);
          } else {
            queueMicrotask(() => queueMicrotask(settle));
          }
          return false;
        },
      },
      handleTextInput(view, from, to, text) {
        if (
          !view.editable ||
          view.composing ||
          !guard.shouldRun() ||
          view.state.schema !== schema
        )
          return false;
        const { doc } = view.state;
        const $from = doc.resolve(from);
        if (
          !$from.parent.isTextblock ||
          $from.parent.type.spec.code ||
          !$from.sameParent(doc.resolve(to))
        )
          return false;
        const tr = view.state.tr.insertText(text, from, to);
        tr.setSelection(TextSelection.create(tr.doc, from + text.length));
        if (!convertInput(tr, pendingInput?.committed)) return false;
        view.dispatch(tr);
        return true;
      },
    },
  });
}

function applyBlockRule(
  tr: Transaction,
  from: number,
  to: number,
  name: string,
  candidate: string,
): boolean {
  const $from = tr.doc.resolve(from);
  const { schema } = tr.doc.type;
  const {
    paragraph,
    heading,
    list_item,
    task_item,
    task_list,
    bullet_list,
    ordered_list,
    blockquote,
    horizontal_rule,
    code_block,
    diagram,
    math_block,
  } = schema.nodes;
  if ($from.parent.type !== paragraph) return false;
  const blockContentStart = $from.start();
  let blockStart = $from.before();
  let current = $from.parent;
  const rest = current.content.cut(to - blockContentStart);
  if (name === "heading") {
    tr.delete(blockContentStart, to).setBlockType(
      blockContentStart,
      blockContentStart,
      heading,
      {
        level: candidate.trimEnd().length,
      },
    );
    tr.setSelection(TextSelection.create(tr.doc, blockContentStart));
    return true;
  }

  const body = paragraph.create(null, rest);
  let replacement: ProseMirrorNode;
  switch (name) {
    case "bullet":
      replacement = bullet_list.create(null, list_item.create(null, body));
      break;
    case "ordered":
      replacement = ordered_list.create(
        { order: Number.parseInt(candidate, 10) },
        list_item.create(null, body),
      );
      break;
    case "task": {
      // Typing "- " has already created a bullet list by the time "[x] " arrives.
      if ($from.depth >= 3) {
        const list = $from.node($from.depth - 2);
        const item = $from.node($from.depth - 1);
        if (
          list.type === bullet_list &&
          list.childCount === 1 &&
          item.childCount === 1
        ) {
          blockStart = $from.before($from.depth - 2);
          current = list;
        }
      }
      replacement = task_list.create(
        null,
        task_item.create({ checked: /\[[xX]\]/.test(candidate) }, body),
      );
      break;
    }
    case "blockquote":
      replacement = blockquote.create(null, body);
      break;
    case "horizontal_rule":
      replacement = horizontal_rule.create();
      break;
    case "math_block":
      replacement = math_block.create({ source: "" });
      break;
    case "fence": {
      const language = candidate.slice(3).trim();
      const engine = language.toLowerCase();
      if (engine === "mermaid" || engine === "plantuml") {
        replacement = diagram.create({ engine, source: "" });
      } else {
        const text = rest.textBetween(0, rest.size, "", "\n");
        replacement = code_block.create(
          { language: language || null },
          text ? schema.text(text) : null,
        );
      }
      break;
    }
    default:
      return false;
  }

  const $block = tr.doc.resolve(blockStart);
  const index = $block.index();
  if (!$block.parent.canReplaceWith(index, index + 1, replacement.type))
    return false;
  tr.replaceWith(
    blockStart,
    blockStart + current.nodeSize,
    replacement.isAtom ? [replacement, body] : replacement,
  );
  const cursor =
    blockStart + (replacement.isAtom ? replacement.nodeSize : 0) + 1;
  tr.setSelection(TextSelection.near(tr.doc.resolve(cursor)));
  return true;
}

export function applyMarkdownBlockOnEnter(
  state: EditorState,
  tr: Transaction,
): boolean {
  const { selection } = state;
  if (!selection.empty) return false;
  const text = selection.$from.parent.textContent;
  const name = /^```[\w-]*$/.test(text)
    ? "fence"
    : text === "---"
      ? "horizontal_rule"
      : text === "$$"
        ? "math_block"
        : undefined;
  return name
    ? applyBlockRule(
        tr,
        selection.$from.start(),
        selection.$from.end(),
        name,
        text,
      )
    : false;
}

export type MarkdownTransaction = Transaction;

export const createInputRules = createMarkdownInputRulesPlugin;
