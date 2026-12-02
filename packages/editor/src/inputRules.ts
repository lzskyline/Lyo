import type { Node as ProseMirrorNode, Schema } from "prosemirror-model";
import {
  type EditorState,
  Plugin,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { normalizeMarkdownPaste } from "./markdownPaste";
import { editorSchema, parseDocumentJson } from "./schema";

export type MarkdownRule = {
  name: string;
  pattern: RegExp;
  kind: "block" | "inline";
};

const TASK_PREFIX = /^(?:[-*–—]\s+)?\[[ xX]?\] /;
const INLINE_RULES = [
  { name: "bold", pattern: /\*\*([^*]+)\*\*$/, mark: "bold" },
  { name: "italic", pattern: /(?:^|[^*])(\*([^*]+)\*)$/, mark: "italic" },
  { name: "strike", pattern: /~~([^~]+)~~$/, mark: "strike" },
  { name: "code", pattern: /`([^`]+)`$/, mark: "code" },
  { name: "link", pattern: /\[([^\]]+)\]\(([^)]+)\)$/, mark: "link" },
  { name: "math", pattern: /\$([^$]+)\$$/, mark: "math_inline" },
];
const BLOCK_RULES: MarkdownRule[] = [
  { name: "heading", pattern: /^#{1,4} $/, kind: "block" },
  { name: "bullet", pattern: /^[-*–—] $/, kind: "block" },
  { name: "ordered", pattern: /^\d+\. $/, kind: "block" },
  {
    name: "task",
    pattern: new RegExp(`${TASK_PREFIX.source}$`),
    kind: "block",
  },
  { name: "blockquote", pattern: /^> $/, kind: "block" },
  { name: "horizontal_rule", pattern: /^--- ?$/, kind: "block" },
  { name: "fence", pattern: /^```[\w-]* $/, kind: "block" },
  { name: "math_block", pattern: /^\$\$ $/, kind: "block" },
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

export function parseMarkdown(
  markdown: string,
  schema: Schema = editorSchema,
): ProseMirrorNode {
  const source = normalizeMarkdownPaste(markdown);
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
    if (/^```(?:mermaid|plantuml)\s*$/i.test(line)) {
      const engine = line.slice(3).trim().toLowerCase();
      const sourceLines: string[] = [];
      index += 1;
      while (index < lines.length && !/^```/.test(lines[index] ?? "")) {
        sourceLines.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({
        type: "diagram",
        attrs: { engine, source: sourceLines.join("\n") },
      });
      continue;
    }
    if (/^```/.test(line)) {
      const language = line.slice(3).trim() || null;
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !/^```/.test(lines[index] ?? "")) {
        code.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({
        type: "code_block",
        attrs: { language },
        content: code.join("\n")
          ? [{ type: "text", text: code.join("\n") }]
          : undefined,
      });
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
    const task = /^(?:[-*]\s+)?\[[ xX]?\]\s+/;
    const bullet = /^[-*]\s+/;
    if (task.test(line)) {
      const items: Record<string, unknown>[] = [];
      while (index < lines.length && task.test(lines[index] ?? "")) {
        const current = lines[index] ?? "";
        items.push({
          type: "task_item",
          attrs: { checked: /^(?:[-*]\s+)?\[[xX]\]/.test(current) },
          content: [paragraph(current.replace(task, ""), schema)],
        });
        index += 1;
      }
      blocks.push({ type: "task_list", content: items });
      continue;
    }
    if (bullet.test(line)) {
      const items: Record<string, unknown>[] = [];
      while (
        index < lines.length &&
        bullet.test(lines[index] ?? "") &&
        !task.test(lines[index] ?? "")
      ) {
        items.push({
          type: "list_item",
          content: [
            paragraph((lines[index] ?? "").replace(bullet, ""), schema),
          ],
        });
        index += 1;
      }
      blocks.push({ type: "bullet_list", content: items });
      continue;
    }
    if (/^\d+\.\s+/.test(line)) {
      const items: Record<string, unknown>[] = [];
      const order = Number(/^\d+/.exec(line)?.[0] ?? 1);
      while (index < lines.length && /^\d+\.\s+/.test(lines[index] ?? "")) {
        const current = lines[index] ?? "";
        items.push({
          type: "list_item",
          content: [paragraph(current.replace(/^\d+\.\s+/, ""), schema)],
        });
        index += 1;
      }
      blocks.push({ type: "ordered_list", attrs: { order }, content: items });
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
    blocks.push(paragraph(line, schema));
    index += 1;
  }
  return parseDocumentJson(
    { type: "doc", content: blocks.length ? blocks : [paragraph("", schema)] },
    schema,
  );
}

export function createMarkdownInputRulesPlugin(
  schema: Schema = editorSchema,
  guard = new ImeInputRuleGuard(),
): Plugin {
  setActiveImeGuard(guard);
  return new Plugin({
    props: {
      handleDOMEvents: {
        compositionstart: () => {
          guard.compositionStart();
          return false;
        },
        compositionend: (view) => {
          guard.compositionEnd();
          // ProseMirror reads the committed DOM change after the event handler.
          setTimeout(() => {
            if (view.isDestroyed || view.composing || !guard.shouldRun())
              return;
            const { selection, doc } = view.state;
            const { $from } = selection;
            if (
              !selection.empty ||
              $from.parent.type !== schema.nodes.paragraph
            )
              return;
            const before = doc.textBetween(
              $from.start(),
              $from.pos,
              "\0",
              "\0",
            );
            const prefix = /^(?:#{1,4}|[-*–—]|\d+\.|>) /.exec(before)?.[0];
            const task = TASK_PREFIX.exec(before)?.[0];
            const candidate = task ?? prefix;
            if (!candidate) return;
            const rule = BLOCK_RULES.find((entry) =>
              entry.pattern.test(candidate),
            );
            if (!rule) return;
            const tr = view.state.tr;
            if (
              applyBlockRule(
                tr,
                $from.start(),
                $from.start() + candidate.length,
                rule.name,
                candidate,
              ) &&
              tr.docChanged
            ) {
              // Preserve the insertion point after any text committed with the prefix.
              const cursor =
                tr.selection.from + before.length - candidate.length;
              view.dispatch(
                tr.setSelection(TextSelection.near(tr.doc.resolve(cursor))),
              );
            }
          }, 0);
          return false;
        },
      },
      handleTextInput(view, from, to, text) {
        if (view.composing || !guard.shouldRun()) return false;
        const { doc } = view.state;
        const $from = doc.resolve(from);
        if (
          !$from.parent.isTextblock ||
          $from.parent.type.spec.code ||
          !$from.sameParent(doc.resolve(to))
        )
          return false;
        const before = doc.textBetween($from.start(), from, "\0", "\0");
        const candidate = before + text;
        const rule = BLOCK_RULES.find((entry) => entry.pattern.test(candidate));
        if (rule)
          return applyInputRule(view, from, to, candidate, rule, schema);
        const inline = INLINE_RULES.find((entry) =>
          entry.pattern.test(candidate),
        );
        return inline
          ? applyInputRule(
              view,
              from,
              to,
              candidate,
              { ...inline, kind: "inline" },
              schema,
              text.length,
            )
          : false;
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

export function applyInputRule(
  view: EditorView,
  from: number,
  to: number,
  candidate: string,
  rule: MarkdownRule,
  schema: Schema,
  inputLength = 0,
): boolean {
  const tr = view.state.tr;
  if (rule.kind === "block") {
    if (!applyBlockRule(tr, from, to, rule.name, candidate)) return false;
  } else {
    const inline = INLINE_RULES.find((entry) => entry.name === rule.name);
    const match = inline?.pattern.exec(candidate);
    if (!inline || !match) return false;
    const full = inline.name === "italic" ? match[1] : match[0];
    const text = inline.name === "italic" ? match[2] : match[1];
    const mark = schema.marks[inline.mark];
    if (!full || !text || full.includes("\0") || !mark) return false;
    const attrs =
      inline.name === "link"
        ? { href: match[2] }
        : inline.name === "math"
          ? { source: text }
          : undefined;
    const start = from - Math.max(0, full.length - inputLength);
    const newPrefix = candidate.slice(
      candidate.length - inputLength,
      candidate.length - full.length,
    );
    const node = schema.text(
      text,
      mark.create(attrs).addToSet(tr.doc.resolve(start).marks()),
    );
    tr.replaceWith(
      start,
      to,
      newPrefix ? [schema.text(newPrefix), node] : node,
    );
    tr.setSelection(
      TextSelection.create(tr.doc, start + newPrefix.length + node.nodeSize),
    );
    tr.setStoredMarks([]);
  }
  view.dispatch(tr);
  return true;
}

export type MarkdownTransaction = Transaction;

export const createInputRules = createMarkdownInputRulesPlugin;
