import type { Mark, Node as ProseMirrorNode } from "prosemirror-model";
import { TextSelection, type Transaction } from "prosemirror-state";
import { editorSchema } from "./schema";

export type MentionQuery = {
  query: string;
  heading?: string;
  trigger: "@" | "[[";
};
export type PageResult = {
  pageId: string;
  label: string;
  heading?: string;
  untitled?: boolean;
};

export function parseMentionQuery(input: string): MentionQuery | undefined {
  const trigger = input.startsWith("[[")
    ? "[["
    : input.startsWith("@")
      ? "@"
      : undefined;
  if (!trigger) return undefined;
  const body = input.slice(trigger.length);
  const [query, heading] = body.split("#", 2);
  return heading === undefined
    ? { query, trigger }
    : { query, heading, trigger };
}

export function createPageMention(
  schema = editorSchema,
  page: PageResult,
): Mark {
  const mark = schema.marks.page_mention;
  if (!mark) throw new Error("page_mention mark is unavailable");
  return mark.create({
    page_id: page.pageId,
    label: page.label,
    anchor: page.heading ?? null,
  });
}

export function insertPageMention(
  tr: Transaction,
  position: number,
  page: PageResult,
  to = position,
): Transaction {
  const mark = createPageMention(tr.doc.type.schema, page);
  const text = tr.doc.type.schema.text(page.label, [mark]);
  tr.replaceWith(position, to, text);
  return tr
    .setSelection(TextSelection.create(tr.doc, position + text.nodeSize))
    .setStoredMarks([]);
}

export function mentionLabel(node: ProseMirrorNode): string | undefined {
  return node.marks.find((mark) => mark.type.name === "page_mention")?.attrs
    .label as string | undefined;
}

export const resolveMentionQuery = parseMentionQuery;
