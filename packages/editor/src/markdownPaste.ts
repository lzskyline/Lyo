import {
  type Node as ProseMirrorNode,
  type Schema,
  Slice,
} from "prosemirror-model";
import { parseMarkdown } from "./inputRules";
import { editorSchema } from "./schema";

export type ClipboardPayload = { text?: string; html?: string };

export function normalizeMarkdownPaste(markdown: string): string {
  return markdown
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function normalizeClipboard(payload: ClipboardPayload | string): string {
  const text =
    typeof payload === "string"
      ? payload
      : (payload.text ?? stripHtml(payload.html ?? ""));
  return normalizeMarkdownPaste(text);
}

function stripHtml(html: string): string {
  return html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

export function pasteMarkdown(
  markdown: string,
  schema: Schema = editorSchema,
): ProseMirrorNode {
  return parseMarkdown(normalizeClipboard(markdown), schema);
}

export function parseMarkdownToSlice(
  schema: Schema,
  markdownText: string,
): Slice {
  const doc = parseMarkdown(markdownText, schema);
  return new Slice(doc.content, 0, 0);
}

export function expandStyleClass(
  style: string | undefined,
  className: string | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (style)
    for (const declaration of style.split(";")) {
      const [key, value] = declaration.split(":");
      if (key && value) result[key.trim()] = value.trim();
    }
  if (className) result.class = className;
  return result;
}

export function preserveTableSpans(
  attrs: Record<string, unknown> | undefined,
): { rowspan: number; colspan: number } {
  return {
    rowspan:
      typeof attrs?.rowspan === "number" && attrs.rowspan > 0
        ? attrs.rowspan
        : 1,
    colspan:
      typeof attrs?.colspan === "number" && attrs.colspan > 0
        ? attrs.colspan
        : 1,
  };
}

export const parseMarkdownPaste = pasteMarkdown;
export const ClipboardNormalizer = {
  normalize: normalizeClipboard,
  normalizeMarkdown: normalizeMarkdownPaste,
};
