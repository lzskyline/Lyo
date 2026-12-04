import {
  Fragment,
  DOMParser as ProseMirrorDOMParser,
  type Node as ProseMirrorNode,
  type Schema,
  Slice,
} from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import { fixTables, TableMap } from "prosemirror-tables";
import { tokens } from "../../design-tokens/src/generated/tokens";
import type { SemanticColor } from "../../doc-schema/src/generated/schema";
import { parseMarkdown } from "./inputRules";
import { codeBlockText, editorSchema, normalizeSemanticColor } from "./schema";

export type ClipboardPayload = { html?: string; text?: string };

export type ClipboardDiagnostics = {
  source: "html" | "tsv" | "markdown";
  tableCount: number;
  removedStyles: number;
  mappedColors: number;
  repairedCells: number;
};

export type NormalizedClipboardResult = {
  doc: ProseMirrorNode;
  slice: Slice;
  table?: ProseMirrorNode;
  diagnostics: ClipboardDiagnostics;
};

type CssRule = {
  selector: string;
  declarations: Record<string, string>;
  specificity: number;
  order: number;
};

type Rgb = [number, number, number];
type Lab = [number, number, number];

const semanticNames = [
  "default",
  "gray",
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
] as const satisfies readonly SemanticColor[];

const namedColors: Record<string, Rgb> = {
  black: [0, 0, 0],
  blue: [0, 0, 255],
  gray: [128, 128, 128],
  green: [0, 128, 0],
  orange: [255, 165, 0],
  purple: [128, 0, 128],
  red: [255, 0, 0],
  transparent: [255, 255, 255],
  white: [255, 255, 255],
  yellow: [255, 255, 0],
};

function parseDeclarations(style: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of style.split(";")) {
    const separator = part.indexOf(":");
    if (separator < 0) continue;
    const key = part.slice(0, separator).trim().toLowerCase();
    const value = part.slice(separator + 1).trim();
    if (key && value) result[key] = value;
  }
  return result;
}

function parseCssRules(styleText: string): CssRule[] {
  const rules: CssRule[] = [];
  let order = 0;
  for (const match of styleText.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const declarations = parseDeclarations(match[2] ?? "");
    for (const selector of (match[1] ?? "").split(",")) {
      const normalized = selector.trim();
      if (!normalized) continue;
      const classes = normalized.match(/\.[\w-]+/g)?.length ?? 0;
      const tag = normalized.replace(/\.[\w-]+/g, "").trim();
      rules.push({
        selector: normalized,
        declarations,
        specificity: classes * 10 + (tag && tag !== "*" ? 1 : 0),
        order: order++,
      });
    }
  }
  return rules;
}

function selectorMatches(element: Element, selector: string): boolean {
  const simple = selector
    .split(/\s+/)
    .at(-1)
    ?.replace(/:[\w-]+(?:\([^)]*\))?/g, "");
  if (!simple) return false;
  const tagMatch = simple.match(/^[a-z][\w-]*/i);
  if (tagMatch && element.tagName.toLowerCase() !== tagMatch[0].toLowerCase())
    return false;
  for (const className of simple.match(/\.[\w-]+/g) ?? []) {
    if (!element.classList.contains(className.slice(1))) return false;
  }
  return true;
}

function stylesFor(element: Element, rules: CssRule[]): Record<string, string> {
  const merged: Record<
    string,
    { value: string; specificity: number; order: number }
  > = {};
  for (const rule of rules) {
    if (!selectorMatches(element, rule.selector)) continue;
    for (const [property, value] of Object.entries(rule.declarations)) {
      const current = merged[property];
      if (
        !current ||
        rule.specificity > current.specificity ||
        (rule.specificity === current.specificity &&
          rule.order >= current.order)
      )
        merged[property] = {
          value,
          specificity: rule.specificity,
          order: rule.order,
        };
    }
  }
  for (const [property, value] of Object.entries(
    parseDeclarations(element.getAttribute("style") ?? ""),
  )) {
    merged[property] = {
      value,
      specificity: 1000,
      order: Number.MAX_SAFE_INTEGER,
    };
  }
  return Object.fromEntries(
    Object.entries(merged).map(([property, entry]) => [property, entry.value]),
  );
}

function parseRgb(value: string): Rgb | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized in namedColors) return namedColors[normalized];
  if (normalized.startsWith("#")) {
    const hex = normalized.slice(1);
    const expanded =
      hex.length === 3
        ? hex
            .split("")
            .map((part) => `${part}${part}`)
            .join("")
        : hex;
    if (!/^[0-9a-f]{6}$/i.test(expanded)) return undefined;
    return [
      Number.parseInt(expanded.slice(0, 2), 16),
      Number.parseInt(expanded.slice(2, 4), 16),
      Number.parseInt(expanded.slice(4, 6), 16),
    ];
  }
  const rgb = normalized.match(
    /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/,
  );
  if (!rgb) return undefined;
  return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
}

function rgbToLab(rgb: Rgb): Lab {
  const linear = rgb.map((value) => {
    const channel = value / 255;
    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const [r, g, b] = linear as Rgb;
  const x = (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047;
  const y = (r * 0.2126 + g * 0.7152 + b * 0.0722) / 1;
  const z = (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883;
  const pivot = (value: number) =>
    value > 0.008856 ? value ** (1 / 3) : 7.787 * value + 16 / 116;
  const fx = pivot(x);
  const fy = pivot(y);
  const fz = pivot(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function distance(a: Lab, b: Lab): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function tokenColor(name: SemanticColor, kind: "bg" | "text"): Rgb | undefined {
  const value = tokens[`semantic-${name}-${kind}` as keyof typeof tokens];
  return typeof value === "string" ? parseRgb(value) : undefined;
}

function mapColor(value: string | undefined): SemanticColor {
  if (!value || value.trim().toLowerCase() === "transparent") return "default";
  const rgb = parseRgb(value);
  if (!rgb) return "default";
  const [r, g, b] = rgb;
  if (r >= 245 && g >= 245 && b >= 245) return "default";
  const lab = rgbToLab(rgb);
  let best: SemanticColor = "default";
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const name of semanticNames) {
    const target = tokenColor(name, "bg");
    if (!target) continue;
    const candidateDistance = distance(lab, rgbToLab(target));
    if (candidateDistance < bestDistance) {
      best = name;
      bestDistance = candidateDistance;
    }
  }
  return normalizeSemanticColor(best);
}

function positiveSpan(value: string | null): number {
  const parsed = Number(value ?? 1);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
}

function getDocument(): Document {
  const current = (globalThis as { document?: Document }).document;
  if (current) return current;
  const Parser = (globalThis as { DOMParser?: typeof DOMParser }).DOMParser;
  if (Parser) return new Parser().parseFromString("<body></body>", "text/html");
  throw new Error("ClipboardNormalizer requires a DOM parser");
}

function repairTable(
  table: HTMLTableElement,
  diagnostics: ClipboardDiagnostics,
): void {
  const rows = Array.from(table.querySelectorAll("tr"));
  const occupied: boolean[][] = [];
  const placements: Array<Array<{ cell: Element; column: number }>> = [];
  let width = 0;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!row) continue;
    occupied[rowIndex] ??= [];
    placements[rowIndex] ??= [];
    let column = 0;
    const cells = Array.from(row.children).filter((child) =>
      /^(TD|TH)$/i.test(child.tagName),
    );
    for (const cell of cells) {
      while (occupied[rowIndex]?.[column]) column += 1;
      const colspan = positiveSpan(cell.getAttribute("colspan"));
      const rowspan = Math.min(
        positiveSpan(cell.getAttribute("rowspan")),
        Math.max(1, rows.length - rowIndex),
      );
      let actualColspan = colspan;
      while (
        actualColspan > 1 &&
        Array.from({ length: rowspan }, (_, offset) => rowIndex + offset).some(
          (rowNumber) =>
            Array.from(
              { length: actualColspan },
              (_, offset) => column + offset,
            ).some((colNumber) => occupied[rowNumber]?.[colNumber]),
        )
      )
        actualColspan -= 1;
      cell.setAttribute("colspan", String(actualColspan));
      cell.setAttribute("rowspan", String(rowspan));
      placements[rowIndex]?.push({ cell, column });
      for (
        let rowNumber = rowIndex;
        rowNumber < rowIndex + rowspan;
        rowNumber += 1
      ) {
        occupied[rowNumber] ??= [];
        const occupancy = occupied[rowNumber];
        if (!occupancy) continue;
        for (
          let colNumber = column;
          colNumber < column + actualColspan;
          colNumber += 1
        )
          occupancy[colNumber] = true;
      }
      column += actualColspan;
      width = Math.max(width, column);
    }
  }
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!row) continue;
    const missing = Array.from({ length: width }, (_, column) => column).filter(
      (column) => !occupied[rowIndex]?.[column],
    );
    const rowPlacements = placements[rowIndex] ?? [];
    for (const column of missing) {
      const filler = table.ownerDocument.createElement("td");
      filler.setAttribute("colspan", "1");
      filler.setAttribute("rowspan", "1");
      rowPlacements.push({ cell: filler, column });
      diagnostics.repairedCells += 1;
      let occupancy = occupied[rowIndex];
      if (!occupancy) {
        occupancy = [];
        occupied[rowIndex] = occupancy;
      }
      occupancy[column] = true;
    }
    row.replaceChildren(
      ...rowPlacements
        .sort((left, right) => left.column - right.column)
        .map((placement) => placement.cell),
    );
  }
}

function cleanHtml(html: string, diagnostics: ClipboardDiagnostics): Document {
  const document = getDocument();
  const Parser = (globalThis as { DOMParser?: typeof DOMParser }).DOMParser;
  const parsed = Parser
    ? new Parser().parseFromString(html, "text/html")
    : (() => {
        const holder = document.implementation.createHTMLDocument("clipboard");
        holder.body.innerHTML = html;
        return holder;
      })();
  const rules = parseCssRules(
    Array.from(parsed.querySelectorAll("style"))
      .map((style) => style.textContent ?? "")
      .join("\n"),
  );
  for (const style of Array.from(parsed.querySelectorAll("style")))
    style.remove();
  for (const pre of parsed.querySelectorAll("pre"))
    pre.textContent = codeBlockText(pre);
  for (const element of Array.from(parsed.querySelectorAll("*"))) {
    if (element.matches("pre")) continue;
    const styles = stylesFor(element, rules);
    const wrapChildren = (tagName: string) => {
      const wrapper = parsed.createElement(tagName);
      while (element.firstChild) wrapper.appendChild(element.firstChild);
      element.appendChild(wrapper);
    };
    const fontWeight = styles["font-weight"]?.toLowerCase();
    const fontStyle = styles["font-style"]?.toLowerCase();
    const decoration = styles["text-decoration"]?.toLowerCase() ?? "";
    if (
      fontWeight === "bold" ||
      (fontWeight !== undefined && Number(fontWeight) >= 600)
    )
      if (!/^(strong|b|th)$/i.test(element.tagName)) wrapChildren("strong");
    if (fontStyle === "italic" && !/^(em|i)$/i.test(element.tagName))
      wrapChildren("em");
    if (decoration.includes("underline") && !/^u$/i.test(element.tagName))
      wrapChildren("u");
    if (
      (decoration.includes("line-through") || decoration.includes("strike")) &&
      !/^(s|del)$/i.test(element.tagName)
    )
      wrapChildren("s");
    const isCell = element.matches("td,th");
    if (isCell) {
      const background = mapColor(
        styles.background ?? styles["background-color"],
      );
      if (background !== "default") {
        element.setAttribute("data-background", background);
        diagnostics.mappedColors += 1;
      }
    }
    if (element.tagName.toLowerCase() === "span") {
      const textColor = mapColor(styles.color);
      const background = mapColor(
        styles.background ?? styles["background-color"],
      );
      if (styles.color && textColor !== "default") {
        element.setAttribute("data-text-color", textColor);
        diagnostics.mappedColors += 1;
      }
      if (styles.background || styles["background-color"]) {
        element.setAttribute("data-bg-color", background);
        diagnostics.mappedColors += 1;
      }
    }
    for (const attribute of Array.from(element.attributes)) {
      if (
        attribute.name === "style" ||
        attribute.name === "class" ||
        attribute.name.toLowerCase().startsWith("mso-") ||
        /^(font|face|size|color|align|valign|width|height)$/i.test(
          attribute.name,
        )
      ) {
        element.removeAttribute(attribute.name);
        diagnostics.removedStyles += 1;
      }
    }
  }
  for (const table of Array.from(parsed.querySelectorAll("table")))
    repairTable(table, diagnostics);
  const paragraphs = Array.from(parsed.querySelectorAll("p"));
  let previousEmpty = false;
  for (const paragraph of paragraphs) {
    const empty =
      paragraph.textContent?.trim() === "" &&
      paragraph.querySelector("br") === null;
    if (empty && previousEmpty) paragraph.remove();
    previousEmpty = empty;
  }
  return parsed;
}

function parseWithSchema(document: Document, schema: Schema): ProseMirrorNode {
  return ProseMirrorDOMParser.fromSchema(schema).parse(document.body);
}

function firstTable(doc: ProseMirrorNode): ProseMirrorNode | undefined {
  let found: ProseMirrorNode | undefined;
  doc.descendants((node) => {
    if (!found && node.type.name === "table") found = node;
    return !found;
  });
  return found;
}

function normalizeDocument(
  doc: ProseMirrorNode,
  schema: Schema,
): ProseMirrorNode {
  const children: ProseMirrorNode[] = [];
  let previousEmpty = false;
  doc.forEach((child) => {
    const empty = child.type.name === "paragraph" && child.content.size === 0;
    if (!(empty && previousEmpty)) children.push(child);
    previousEmpty = empty;
  });
  const folded = children.length > 0 ? doc.copy(Fragment.from(children)) : doc;
  let state = EditorState.create({ schema, doc: folded });
  for (let round = 0; round < 2; round += 1) {
    const transaction = fixTables(state);
    if (!transaction?.docChanged) break;
    state = state.apply(transaction);
  }
  state.doc.check();
  return state.doc;
}

export function normalizeClipboardHtml(
  html: string,
  schema: Schema = editorSchema,
): NormalizedClipboardResult {
  const diagnostics: ClipboardDiagnostics = {
    source: "html",
    tableCount: 0,
    removedStyles: 0,
    mappedColors: 0,
    repairedCells: 0,
  };
  const document = cleanHtml(html, diagnostics);
  diagnostics.tableCount = document.querySelectorAll("table").length;
  const doc = normalizeDocument(parseWithSchema(document, schema), schema);
  const table = firstTable(doc);
  if (table) TableMap.get(table);
  doc.check();
  return table
    ? { doc, slice: new Slice(doc.content, 0, 0), table, diagnostics }
    : { doc, slice: new Slice(doc.content, 0, 0), diagnostics };
}

export function normalizeClipboardTsv(
  tsv: string,
  schema: Schema = editorSchema,
): NormalizedClipboardResult {
  const rows = tsv
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((row) => row.length > 0)
    .map((row) => row.split("\t"));
  if (rows.length === 0) rows.push([""]);
  const width = Math.max(1, ...rows.map((row) => row.length));
  const tableType = schema.nodes.table;
  const rowType = schema.nodes.table_row;
  const cellType = schema.nodes.table_cell;
  const paragraphType = schema.nodes.paragraph;
  const docType = schema.nodes.doc;
  if (!tableType || !rowType || !cellType || !paragraphType || !docType)
    throw new Error("Clipboard schema does not contain table nodes");
  const table = tableType.create(
    null,
    rows.map((row) =>
      rowType.create(
        null,
        Array.from({ length: width }, (_, index) =>
          cellType.create(
            null,
            paragraphType.create(null, schema.text(row[index] ?? "")),
          ),
        ),
      ),
    ),
  );
  const doc = normalizeDocument(docType.create(null, [table]), schema);
  const normalizedTable = firstTable(doc) ?? table;
  const diagnostics: ClipboardDiagnostics = {
    source: "tsv",
    tableCount: 1,
    removedStyles: 0,
    mappedColors: 0,
    repairedCells: 0,
  };
  TableMap.get(normalizedTable);
  doc.check();
  return {
    doc,
    slice: new Slice(doc.content, 0, 0),
    table: normalizedTable,
    diagnostics,
  };
}

export function normalizeClipboardPayload(
  payload: ClipboardPayload,
  schema: Schema = editorSchema,
): NormalizedClipboardResult {
  if (payload.html?.trim()) return normalizeClipboardHtml(payload.html, schema);
  const text = payload.text ?? "";
  if (text.includes("\t")) return normalizeClipboardTsv(text, schema);
  const doc = normalizeDocument(parseMarkdown(text, schema), schema);
  return {
    doc,
    slice: new Slice(doc.content, 0, 0),
    diagnostics: {
      source: "markdown",
      tableCount: 0,
      removedStyles: 0,
      mappedColors: 0,
      repairedCells: 0,
    },
  };
}

export const ClipboardNormalizer = {
  normalizeClipboardHtml,
  normalizeClipboardTsv,
  normalizeClipboardPayload,
};
