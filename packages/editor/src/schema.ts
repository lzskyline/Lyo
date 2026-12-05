import {
  Fragment,
  type MarkSpec,
  type NodeSpec,
  type Node as ProseMirrorNode,
  Schema,
} from "prosemirror-model";
import {
  markNames,
  nodeNames,
  type SemanticColor,
  semanticColors,
} from "../../doc-schema/src/generated/schema";

export function codeBlockText(pre: HTMLElement | DocumentFragment): string {
  if (!pre.querySelector("br")) return pre.textContent ?? "";
  const copy = pre.cloneNode(true) as typeof pre;
  for (const br of copy.querySelectorAll("br")) br.replaceWith("\n");
  return copy.textContent ?? "";
}

const colorSet = new Set<string>(semanticColors);

export function normalizeSemanticColor(value: unknown): SemanticColor {
  return typeof value === "string" && colorSet.has(value)
    ? (value as SemanticColor)
    : "default";
}

const optionalString = { default: null } as const;

function positiveSpan(value: string | null): number {
  const parsed = Number(value ?? 1);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
}

function parseColwidth(
  value: string | null | undefined,
  colspan = 1,
): number[] | null {
  if (!value) return null;
  const widths = value.split(",").map((part) => Number(part.trim()));
  return widths.length === colspan &&
    widths.every((width) => Number.isInteger(width) && width > 0)
    ? widths
    : null;
}

function colwidthAttr(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const widths = value.filter(
    (width): width is number => Number.isInteger(width) && width > 0,
  );
  return widths.length > 0 ? widths.join(",") : undefined;
}

const nodeSpecs: Record<string, NodeSpec> = {
  doc: { content: "block+" },
  paragraph: {
    content: "inline*",
    group: "block",
    parseDOM: [{ tag: "p" }],
    toDOM: () => ["p", 0],
  },
  heading: {
    attrs: { level: { default: 1 } },
    content: "inline*",
    group: "block",
    parseDOM: [1, 2, 3, 4].map((level) => ({
      tag: `h${level}`,
      attrs: { level },
    })),
    toDOM: (node) => [`h${node.attrs.level}`, 0],
  },
  bullet_list: {
    content: "list_item+",
    group: "block",
    parseDOM: [{ tag: "ul:not([data-type=task-list])" }],
    toDOM: () => ["ul", 0],
  },
  ordered_list: {
    attrs: { order: { default: 1 } },
    content: "list_item+",
    group: "block",
    parseDOM: [
      {
        tag: "ol",
        getAttrs: (dom) => ({
          order: Number((dom as HTMLOListElement).start || 1),
        }),
      },
    ],
    toDOM: (node) => ["ol", { start: node.attrs.order }, 0],
  },
  list_item: {
    content: "block+",
    parseDOM: [{ tag: "li:not([data-type=task-item])" }],
    toDOM: () => ["li", 0],
  },
  task_list: {
    content: "task_item+",
    group: "block",
    parseDOM: [{ tag: "ul[data-type=task-list]" }],
    toDOM: () => ["ul", { "data-type": "task-list" }, 0],
  },
  task_item: {
    attrs: { checked: { default: false } },
    content: "block+",
    parseDOM: [
      {
        tag: "li[data-type=task-item]",
        getAttrs: (dom) => ({
          checked: (dom as HTMLElement).dataset.checked === "true",
        }),
      },
    ],
    toDOM: (node) => [
      "li",
      {
        "data-type": "task-item",
        "data-checked": String(Boolean(node.attrs.checked)),
      },
      0,
    ],
  },
  blockquote: {
    content: "block+",
    group: "block",
    parseDOM: [{ tag: "blockquote" }],
    toDOM: () => ["blockquote", 0],
  },
  callout: {
    attrs: { tone: { default: "default" }, icon: optionalString },
    content: "block+",
    group: "block",
    parseDOM: [
      {
        tag: "div[data-type=callout]",
        getAttrs: (dom) => ({
          tone: normalizeSemanticColor((dom as HTMLElement).dataset.tone),
          icon: (dom as HTMLElement).dataset.icon ?? null,
        }),
      },
    ],
    toDOM: (node) => [
      "div",
      {
        "data-type": "callout",
        "data-tone": normalizeSemanticColor(node.attrs.tone),
        ...(node.attrs.icon ? { "data-icon": node.attrs.icon } : {}),
      },
      0,
    ],
  },
  toggle: {
    attrs: { open: { default: false }, summary: optionalString },
    content: "block+",
    group: "block",
    parseDOM: [
      {
        tag: "details[data-type=toggle]",
        getAttrs: (dom) => ({
          open: dom.hasAttribute("open"),
          summary:
            dom.dataset.summary ??
            (dom.querySelector(":scope > summary")?.textContent || null),
        }),
        contentElement: (dom) => {
          const copy = dom.cloneNode(true) as HTMLElement;
          copy.querySelector(":scope > summary")?.remove();
          return copy.querySelector(":scope > [data-toggle-body]") ?? copy;
        },
      },
      {
        tag: "div[data-type=toggle]",
        getAttrs: (dom) => ({
          open: dom.dataset.open === "true",
          summary: dom.dataset.summary ?? null,
        }),
        contentElement: (dom) =>
          dom.querySelector(":scope > [data-toggle-body]") ?? dom,
      },
    ],
    toDOM: (node) => [
      "details",
      {
        "data-type": "toggle",
        ...(node.attrs.open ? { open: "" } : {}),
        ...(node.attrs.summary ? { "data-summary": node.attrs.summary } : {}),
      },
      ["summary", node.attrs.summary ?? ""],
      ["div", { "data-toggle-body": "" }, 0],
    ],
  },
  horizontal_rule: {
    group: "block",
    atom: true,
    parseDOM: [{ tag: "hr" }],
    toDOM: () => ["hr"],
  },
  code_block: {
    attrs: { language: optionalString, wrap: { default: false } },
    content: "text*",
    group: "block",
    code: true,
    createGapCursor: true,
    parseDOM: [
      {
        tag: "pre",
        preserveWhitespace: "full",
        getContent: (dom, schema) => {
          const text = codeBlockText(dom as HTMLElement);
          return text ? Fragment.from(schema.text(text)) : Fragment.empty;
        },
        getAttrs: (dom) => ({
          language: (dom as HTMLElement).dataset.language ?? null,
          wrap: (dom as HTMLElement).dataset.wrap === "true",
        }),
      },
    ],
    toDOM: (node) => [
      "pre",
      {
        ...(node.attrs.language
          ? { "data-language": node.attrs.language }
          : {}),
        "data-wrap": String(Boolean(node.attrs.wrap)),
      },
      ["code", 0],
    ],
  },
  table: {
    content: "table_row+",
    group: "block",
    tableRole: "table",
    parseDOM: [{ tag: "table" }],
    toDOM: () => ["table", ["tbody", 0]],
  },
  table_row: {
    content: "(table_cell | table_header)+",
    tableRole: "row",
    parseDOM: [{ tag: "tr" }],
    toDOM: () => ["tr", 0],
  },
  table_header: {
    attrs: {
      colspan: { default: 1 },
      rowspan: { default: 1 },
      colwidth: { default: null },
      background: { default: "default" },
    },
    tableRole: "header_cell",
    content: "block+",
    parseDOM: [
      {
        tag: "th",
        getAttrs: (dom) => {
          const element = dom as HTMLElement;
          return {
            colspan: positiveSpan(element.getAttribute("colspan")),
            rowspan: positiveSpan(element.getAttribute("rowspan")),
            colwidth: parseColwidth(
              element.dataset.colwidth,
              positiveSpan(element.getAttribute("colspan")),
            ),
            background: normalizeSemanticColor(element.dataset.background),
          };
        },
      },
    ],
    toDOM: (node) => [
      "th",
      {
        colspan: node.attrs.colspan,
        rowspan: node.attrs.rowspan,
        ...(colwidthAttr(node.attrs.colwidth)
          ? { "data-colwidth": colwidthAttr(node.attrs.colwidth) }
          : {}),
        "data-background": normalizeSemanticColor(node.attrs.background),
      },
      0,
    ],
  },
  table_cell: {
    attrs: {
      colspan: { default: 1 },
      rowspan: { default: 1 },
      colwidth: { default: null },
      background: { default: "default" },
    },
    tableRole: "cell",
    content: "block+",
    parseDOM: [
      {
        tag: "td",
        getAttrs: (dom) => {
          const element = dom as HTMLElement;
          return {
            colspan: positiveSpan(element.getAttribute("colspan")),
            rowspan: positiveSpan(element.getAttribute("rowspan")),
            colwidth: parseColwidth(
              element.dataset.colwidth,
              positiveSpan(element.getAttribute("colspan")),
            ),
            background: normalizeSemanticColor(element.dataset.background),
          };
        },
      },
    ],
    toDOM: (node) => [
      "td",
      {
        colspan: node.attrs.colspan,
        rowspan: node.attrs.rowspan,
        ...(colwidthAttr(node.attrs.colwidth)
          ? { "data-colwidth": colwidthAttr(node.attrs.colwidth) }
          : {}),
        "data-background": normalizeSemanticColor(node.attrs.background),
      },
      0,
    ],
  },
  image: {
    attrs: {
      src: {},
      alt: optionalString,
      width: { default: null },
      widthPercent: { default: null },
      align: { default: "center" },
      caption: optionalString,
    },
    group: "block",
    atom: true,
    parseDOM: [
      {
        tag: "figure[data-type=image] img[src], img[src]",
        getAttrs: (dom) => ({
          src: (dom as HTMLImageElement).src,
          alt: (dom as HTMLImageElement).alt || null,
          width: (dom as HTMLImageElement).width || null,
          widthPercent:
            Number(
              (dom.parentElement as HTMLElement | null)?.dataset.widthPercent ??
                (dom as HTMLElement).dataset.widthPercent,
            ) || null,
          align:
            (dom.parentElement as HTMLElement | null)?.dataset.align ??
            (dom as HTMLElement).dataset.align ??
            "center",
          caption:
            (dom.parentElement as HTMLElement | null)?.querySelector(
              "figcaption",
            )?.textContent ||
            (dom as HTMLElement).dataset.caption ||
            null,
        }),
      },
      // 图注已经由 getAttrs 读进 attrs；不忽略 figcaption 的话，复制带图注的图片再粘贴
      // 会把 figcaption 的文字再解析成一个段落。
      { tag: "figure[data-type=image] > figcaption", ignore: true },
    ],
    toDOM: (node) => [
      "figure",
      {
        "data-type": "image",
        "data-align": node.attrs.align,
        ...(node.attrs.widthPercent
          ? { "data-width-percent": node.attrs.widthPercent }
          : {}),
      },
      [
        "img",
        {
          src: node.attrs.src,
          ...(node.attrs.alt ? { alt: node.attrs.alt } : {}),
          ...(node.attrs.width ? { width: node.attrs.width } : {}),
        },
      ],
      ...(node.attrs.caption ? [["figcaption", node.attrs.caption]] : []),
    ],
  },
  file_attachment: {
    attrs: { id: {}, name: {}, mime: {}, size: {} },
    group: "block",
    atom: true,
    parseDOM: [
      {
        tag: "div[data-type=file-attachment]",
        getAttrs: (dom) => ({
          id: (dom as HTMLElement).dataset.id ?? "",
          name: (dom as HTMLElement).dataset.name ?? "",
          mime: (dom as HTMLElement).dataset.mime ?? "application/octet-stream",
          size: Number((dom as HTMLElement).dataset.size ?? 0),
        }),
      },
    ],
    toDOM: (node) => [
      "div",
      {
        "data-type": "file-attachment",
        "data-id": node.attrs.id,
        "data-name": node.attrs.name,
        "data-mime": node.attrs.mime,
        "data-size": node.attrs.size,
      },
      node.attrs.name,
    ],
  },
  diagram: {
    attrs: { engine: {}, source: {} },
    group: "block",
    atom: true,
    parseDOM: [
      {
        tag: "pre[data-type=diagram]",
        getAttrs: (dom) => ({
          engine: (dom as HTMLElement).dataset.engine ?? "mermaid",
          source: (dom as HTMLElement).textContent ?? "",
        }),
      },
    ],
    toDOM: (node) => [
      "pre",
      { "data-type": "diagram", "data-engine": node.attrs.engine },
      node.attrs.source,
    ],
  },
  math_block: {
    attrs: { source: {} },
    group: "block",
    atom: true,
    parseDOM: [
      {
        tag: "div[data-type=math-block]",
        getAttrs: (dom) => ({
          source:
            (dom as HTMLElement).dataset.source ??
            (dom as HTMLElement).textContent ??
            "",
        }),
      },
    ],
    toDOM: (node) => [
      "div",
      { "data-type": "math-block", "data-source": node.attrs.source },
      node.attrs.source,
    ],
  },
  unknown_block: {
    attrs: {
      original_type: { default: "unknown_block" },
      raw: { default: "" },
    },
    group: "block",
    atom: true,
    parseDOM: [
      {
        tag: "div[data-type=unknown-block]",
        getAttrs: (dom) => ({
          original_type:
            (dom as HTMLElement).dataset.originalType ?? "unknown_block",
          raw: (dom as HTMLElement).dataset.raw ?? dom.textContent ?? "",
        }),
      },
    ],
    toDOM: (node) => [
      "div",
      {
        "data-type": "unknown-block",
        "data-original-type": node.attrs.original_type,
        "data-raw": node.attrs.raw,
      },
      node.attrs.raw,
    ],
  },
  hard_break: {
    inline: true,
    group: "inline",
    selectable: false,
    parseDOM: [{ tag: "br" }],
    toDOM: () => ["br"],
  },
  text: { group: "inline" },
};

const markSpecs: Record<string, MarkSpec> = {
  bold: {
    parseDOM: [{ tag: "strong" }, { tag: "b", getAttrs: () => null }],
    toDOM: () => ["strong", 0],
  },
  italic: {
    parseDOM: [{ tag: "em" }, { tag: "i", getAttrs: () => null }],
    toDOM: () => ["em", 0],
  },
  underline: { parseDOM: [{ tag: "u" }], toDOM: () => ["u", 0] },
  strike: {
    parseDOM: [{ tag: "s" }, { tag: "del", getAttrs: () => null }],
    toDOM: () => ["s", 0],
  },
  code: {
    excludes: "_",
    parseDOM: [{ tag: "code" }],
    toDOM: () => ["code", 0],
  },
  link: {
    attrs: { href: {}, title: optionalString },
    inclusive: false,
    parseDOM: [
      {
        tag: "a[href]",
        getAttrs: (dom) => ({
          href: (dom as HTMLAnchorElement).getAttribute("href"),
          title: (dom as HTMLAnchorElement).getAttribute("title"),
        }),
      },
    ],
    toDOM: (mark) => [
      "a",
      {
        href: mark.attrs.href,
        ...(mark.attrs.title ? { title: mark.attrs.title } : {}),
      },
      0,
    ],
  },
  text_color: {
    attrs: { color: { default: "default" } },
    parseDOM: [
      {
        tag: "span[data-text-color]",
        getAttrs: (dom) => ({
          color: normalizeSemanticColor((dom as HTMLElement).dataset.textColor),
        }),
      },
    ],
    toDOM: (mark) => [
      "span",
      { "data-text-color": normalizeSemanticColor(mark.attrs.color) },
      0,
    ],
  },
  bg_color: {
    attrs: { color: { default: "default" } },
    parseDOM: [
      {
        tag: "span[data-bg-color]",
        getAttrs: (dom) => ({
          color: normalizeSemanticColor((dom as HTMLElement).dataset.bgColor),
        }),
      },
    ],
    toDOM: (mark) => [
      "span",
      { "data-bg-color": normalizeSemanticColor(mark.attrs.color) },
      0,
    ],
  },
  math_inline: {
    attrs: { source: {} },
    parseDOM: [
      {
        tag: "span[data-type=math-inline]",
        getAttrs: (dom) => ({
          source: dom.textContent || (dom as HTMLElement).dataset.source || "",
        }),
      },
    ],
    toDOM: (mark) => [
      "span",
      // data-source is retained for clipboard compatibility, while the text child is authoritative.
      { "data-type": "math-inline", "data-source": mark.attrs.source },
      ["span", { class: "lyo-math-inline__source" }, 0],
    ],
  },
  page_mention: {
    attrs: { page_id: {}, label: optionalString, anchor: optionalString },
    inclusive: false,
    parseDOM: [
      {
        tag: "a[data-type=page-mention]",
        getAttrs: (dom) => ({
          page_id: (dom as HTMLElement).dataset.pageId ?? "",
          label: (dom as HTMLElement).dataset.label ?? dom.textContent ?? null,
          anchor: (dom as HTMLElement).dataset.anchor ?? null,
        }),
      },
    ],
    toDOM: (mark) => [
      "a",
      {
        "data-type": "page-mention",
        "data-page-id": mark.attrs.page_id,
        ...(mark.attrs.label ? { "data-label": mark.attrs.label } : {}),
        ...(mark.attrs.anchor ? { "data-anchor": mark.attrs.anchor } : {}),
      },
      0,
    ],
  },
};

function constrainedNodeSpecs(): Record<string, NodeSpec> {
  return Object.fromEntries(
    nodeNames.map((name) => [name, nodeSpecs[name] ?? { group: "block" }]),
  ) as Record<string, NodeSpec>;
}

function constrainedMarkSpecs(): Record<string, MarkSpec> {
  return Object.fromEntries(
    markNames.map((name) => [name, markSpecs[name] ?? {}]),
  ) as Record<string, MarkSpec>;
}

export function createEditorSchema(): Schema {
  return new Schema({
    nodes: {
      ...constrainedNodeSpecs(),
      hard_break: nodeSpecs.hard_break as NodeSpec,
    },
    marks: constrainedMarkSpecs(),
  });
}

export const editorSchema = createEditorSchema();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownNode(value: Record<string, unknown>): Record<string, unknown> {
  const originalType =
    typeof value.type === "string" ? value.type : "unknown_block";
  return {
    type: "unknown_block",
    attrs: {
      original_type: originalType,
      raw: JSON.stringify(value),
    },
  };
}

function sanitizeNode(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return { type: "paragraph" };
  const type = typeof value.type === "string" ? value.type : "unknown_block";
  if (
    type !== "hard_break" &&
    !nodeNames.includes(type as (typeof nodeNames)[number])
  )
    return unknownNode(value);
  const attrs = isRecord(value.attrs) ? { ...value.attrs } : undefined;
  if (attrs && "tone" in attrs) attrs.tone = normalizeSemanticColor(attrs.tone);
  if (attrs && "background" in attrs)
    attrs.background = normalizeSemanticColor(attrs.background);
  if (attrs && "color" in attrs)
    attrs.color = normalizeSemanticColor(attrs.color);
  const content = Array.isArray(value.content)
    ? value.content.map(sanitizeNode)
    : undefined;
  const marks = Array.isArray(value.marks)
    ? value.marks
        .filter(isRecord)
        .map((mark) => {
          const markType = typeof mark.type === "string" ? mark.type : "";
          if (!markNames.includes(markType as (typeof markNames)[number]))
            return undefined;
          const markAttrs = isRecord(mark.attrs)
            ? { ...mark.attrs }
            : undefined;
          if (markAttrs && "color" in markAttrs)
            markAttrs.color = normalizeSemanticColor(markAttrs.color);
          return markAttrs === undefined
            ? { type: markType }
            : { type: markType, attrs: markAttrs };
        })
        .filter(
          (mark): mark is { type: string; attrs?: Record<string, unknown> } =>
            mark !== undefined,
        )
    : undefined;
  const result: Record<string, unknown> = { type };
  if (attrs !== undefined) result.attrs = attrs;
  if (content !== undefined && content.length > 0) result.content = content;
  if (marks !== undefined && marks.length > 0) result.marks = marks;
  if (typeof value.text === "string" && type === "text")
    result.text = value.text;
  return result;
}

export function normalizeDocumentJson(value: unknown): Record<string, unknown> {
  const root = sanitizeNode(value);
  if (root.type !== "doc") return { type: "doc", content: [root] };
  const content =
    Array.isArray(root.content) && root.content.length > 0
      ? root.content
      : [{ type: "paragraph" }];
  return { ...root, content };
}

export function parseDocumentJson(
  schema: Schema,
  value: unknown,
): ProseMirrorNode;
export function parseDocumentJson(
  value: unknown,
  schema?: Schema,
): ProseMirrorNode;
export function parseDocumentJson(
  first: Schema | unknown,
  second: unknown = editorSchema,
): ProseMirrorNode {
  const schema =
    first instanceof Schema
      ? first
      : second instanceof Schema
        ? second
        : editorSchema;
  const value = first instanceof Schema ? second : first;
  return schema.nodeFromJSON(normalizeDocumentJson(value));
}

export function createEmptyDocument(
  schema: Schema = editorSchema,
): ProseMirrorNode {
  return (
    schema.topNodeType.createAndFill() ??
    schema.node("doc", [schema.nodes.paragraph.create()])
  );
}

export const createSchema = createEditorSchema;
export const lyoSchema = editorSchema;
