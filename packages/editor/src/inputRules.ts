import type { Node as ProseMirrorNode, Schema } from "prosemirror-model";
import { Plugin, type Transaction } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { normalizeMarkdownPaste } from "./markdownPaste";
import { editorSchema, parseDocumentJson } from "./schema";

export type MarkdownRule = {
  name: string;
  pattern: RegExp;
  kind: "block" | "inline";
};

const RULES: MarkdownRule[] = [
  { name: "heading", pattern: /^#{1,4} $/, kind: "block" },
  { name: "bullet", pattern: /^(?:-|\*) $/, kind: "block" },
  { name: "ordered", pattern: /^\d+\. $/, kind: "block" },
  { name: "task", pattern: /^\[[ xX]?\] $/, kind: "block" },
  { name: "blockquote", pattern: /^> $/, kind: "block" },
  { name: "horizontal_rule", pattern: /^---$/, kind: "block" },
  { name: "fence", pattern: /^```[\w-]*$/, kind: "block" },
  { name: "math_block", pattern: /^\$\$$/, kind: "block" },
  { name: "bold", pattern: /\*\*[^*]+\*\*$/, kind: "inline" },
  { name: "italic", pattern: /\*[^*]+\*$/, kind: "inline" },
  { name: "strike", pattern: /~~[^~]+~~$/, kind: "inline" },
  { name: "code", pattern: /`[^`]+`$/, kind: "inline" },
  { name: "link", pattern: /\[[^\]]+\]\([^)]+\)$/, kind: "inline" },
  { name: "math", pattern: /\$[^$]+\$$/, kind: "inline" },
];

export function markdownInputRules(): MarkdownRule[] {
  return RULES.map((rule) => ({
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
    if (/^(?:[-*]\s+)?\[[ xX]\]\s+/.test(line)) {
      const items: Record<string, unknown>[] = [];
      while (
        index < lines.length &&
        /^(?:[-*]\s+)?\[[ xX]\]\s+/.test(lines[index] ?? "")
      ) {
        const current = lines[index] ?? "";
        items.push({
          type: "task_item",
          attrs: { checked: /^\[[xX]\]/.test(current) },
          content: [
            paragraph(current.replace(/^(?:[-*]\s+)?\[[ xX]\]\s+/, ""), schema),
          ],
        });
        index += 1;
      }
      blocks.push({ type: "task_list", content: items });
      continue;
    }
    if (/^(?:[-*])\s+/.test(line)) {
      const items: Record<string, unknown>[] = [];
      while (index < lines.length && /^(?:[-*])\s+/.test(lines[index] ?? "")) {
        items.push({
          type: "list_item",
          content: [
            paragraph((lines[index] ?? "").replace(/^(?:[-*])\s+/, ""), schema),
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
        compositionend: () => {
          guard.compositionEnd();
          return false;
        },
      },
      handleTextInput(
        view: EditorView,
        from: number,
        to: number,
        text: string,
      ): boolean {
        if (!guard.shouldRun()) return false;
        const before = view.state.doc.textBetween(
          Math.max(0, from - 8),
          from,
          "\n",
          "\n",
        );
        const candidate = before + text;
        const rule = RULES.find((entry) => entry.pattern.test(candidate));
        if (!rule) return false;
        return applyInputRule(view, from, to, candidate, rule, schema);
      },
    },
  });
}

export function applyInputRule(
  view: EditorView,
  from: number,
  to: number,
  candidate: string,
  rule: MarkdownRule,
  schema: Schema,
): boolean {
  const start = from - candidate.length;
  const parent = view.state.selection.$from.parent;
  const blockStart = view.state.selection.$from.before(
    view.state.selection.$from.depth,
  );
  const blockEnd = blockStart + parent.nodeSize;
  if (rule.kind === "inline") {
    const patterns: Array<{
      regex: RegExp;
      mark: string;
      attrs?: (match: RegExpExecArray) => Record<string, unknown> | undefined;
    }> = [
      { regex: /\*\*([^*]+)\*\*$/, mark: "bold" },
      { regex: /\*([^*]+)\*$/, mark: "italic" },
      { regex: /~~([^~]+)~~$/, mark: "strike" },
      { regex: /`([^`]+)`$/, mark: "code" },
      {
        regex: /\[([^\]]+)\]\(([^)]+)\)$/,
        mark: "link",
        attrs: (match) => ({ href: match[2] }),
      },
      {
        regex: /\$([^$]+)\$$/,
        mark: "math_inline",
        attrs: (match) => ({ source: match[1] }),
      },
    ];
    const match = patterns
      .map((entry) => ({ entry, match: entry.regex.exec(candidate) }))
      .find((value) => value.match);
    if (!match?.match) return false;
    const text = match.match[1] ?? "";
    const markType = schema.marks[match.entry.mark];
    if (!markType) return false;
    const node = schema.text(text, [
      markType.create(match.entry.attrs?.(match.match)),
    ]);
    view.dispatch(view.state.tr.replaceWith(start, to, node));
    return true;
  }
  const tr = view.state.tr;
  const heading = /^(#{1,4})\s$/.exec(candidate);
  if (heading) {
    tr.delete(start, to).setBlockType(start, start, schema.nodes.heading, {
      level: heading[1]?.length ?? 1,
    });
    view.dispatch(tr);
    return true;
  }
  if (/^(?:-|\*)\s$/.test(candidate)) {
    const item = schema.nodes.list_item.create(
      null,
      schema.nodes.paragraph.create(),
    );
    tr.replaceWith(
      blockStart,
      blockEnd,
      schema.nodes.bullet_list.create(null, item),
    );
    view.dispatch(tr);
    return true;
  }
  if (/^\d+\.\s$/.test(candidate)) {
    const order = Number(/^\d+/.exec(candidate)?.[0] ?? 1);
    const item = schema.nodes.list_item.create(
      null,
      schema.nodes.paragraph.create(),
    );
    tr.replaceWith(
      blockStart,
      blockEnd,
      schema.nodes.ordered_list.create({ order }, item),
    );
    view.dispatch(tr);
    return true;
  }
  if (/^(?:-\s+)?\[[ xX]?\]\s$/.test(candidate)) {
    const checked = /\[[xX]\]/.test(candidate);
    const item = schema.nodes.task_item.create(
      { checked },
      schema.nodes.paragraph.create(),
    );
    tr.replaceWith(
      blockStart,
      blockEnd,
      schema.nodes.task_list.create(null, item),
    );
    view.dispatch(tr);
    return true;
  }
  if (/^>\s$/.test(candidate)) {
    tr.replaceWith(
      blockStart,
      blockEnd,
      schema.nodes.blockquote.create(null, schema.nodes.paragraph.create()),
    );
    view.dispatch(tr);
    return true;
  }
  if (/^---\s?$/.test(candidate)) {
    tr.replaceWith(blockStart, blockEnd, schema.nodes.horizontal_rule.create());
    view.dispatch(tr);
    return true;
  }
  if (/^```(?:mermaid|plantuml)\s*$/i.test(candidate)) {
    tr.replaceWith(
      blockStart,
      blockEnd,
      schema.nodes.diagram.create({
        engine: candidate.slice(3).trim().toLowerCase(),
        source: "",
      }),
    );
    view.dispatch(tr);
    return true;
  }
  if (/^```[\w-]*$/.test(candidate)) {
    tr.replaceWith(
      blockStart,
      blockEnd,
      schema.nodes.code_block.create({
        language: candidate.slice(3).trim() || null,
        wrap: false,
      }),
    );
    view.dispatch(tr);
    return true;
  }
  if (/^\$\$$/.test(candidate)) {
    tr.replaceWith(
      blockStart,
      blockEnd,
      schema.nodes.math_block.create({ source: "" }),
    );
    view.dispatch(tr);
    return true;
  }
  return false;
}

export type MarkdownTransaction = Transaction;

export const createInputRules = createMarkdownInputRulesPlugin;
