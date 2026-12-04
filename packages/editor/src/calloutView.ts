import { loroSyncPluginKey } from "loro-prosemirror";
import type { Node as ProseMirrorNode } from "prosemirror-model";
import { TextSelection, type Transaction } from "prosemirror-state";
import type { EditorView, NodeView } from "prosemirror-view";
import { normalizeSemanticColor } from "./schema";

export function createCalloutView(
  initial: ProseMirrorNode,
  view: EditorView,
): NodeView {
  const document = view.dom.ownerDocument;
  const dom = document.createElement("div");
  dom.dataset.type = "callout";
  const icon = document.createElement("span");
  icon.className = "lyo-callout__icon";
  icon.setAttribute("contenteditable", "false");
  icon.setAttribute("aria-hidden", "true");
  const contentDOM = document.createElement("div");
  contentDOM.className = "lyo-callout__body";
  dom.append(icon, contentDOM);
  const update = (node: ProseMirrorNode) => {
    if (node.type !== initial.type) return false;
    const tone = normalizeSemanticColor(node.attrs.tone);
    if (dom.dataset.tone !== tone) dom.dataset.tone = tone;
    const glyph = node.attrs.icon ?? "💡";
    if (icon.textContent !== glyph) icon.textContent = glyph;
    return true;
  };
  update(initial);
  return {
    dom,
    contentDOM,
    update,
    ignoreMutation: (mutation) =>
      mutation.type !== "selection" && icon.contains(mutation.target),
  };
}

const protectedContainers = new Set([
  "callout",
  "blockquote",
  "toggle",
  "list_item",
  "task_item",
  "table_cell",
  "table_header",
]);

export function protectCompositionContainers(
  view: EditorView,
  tr: Transaction,
): Transaction | null {
  const composition = tr.getMeta("composition");
  if (
    !tr.docChanged ||
    (!view.composing && composition === undefined) ||
    tr.getMeta(loroSyncPluginKey)
  )
    return tr;
  const before = tr.before;
  const start = before.content.findDiffStart(tr.doc.content);
  if (start === null) return tr;
  const end = before.content.findDiffEnd(tr.doc.content)?.a ?? start;
  const { $from, $to } = view.state.selection;
  const lost: { node: ProseMirrorNode; pos: number }[] = [];
  // Include the caret's ancestor boundaries for a diff that starts or ends
  // exactly on a replaced paragraph boundary.
  before.nodesBetween(
    Math.min(start, $from.pos),
    Math.max(start, end, $to.pos),
    (node, pos) => {
      if (!protectedContainers.has(node.type.name)) return;
      const from = tr.mapping.map(pos, 1);
      const to = tr.mapping.map(pos + node.nodeSize, -1);
      const after = tr.doc.nodeAt(from);
      if (after?.type === node.type && from + after.nodeSize === to) return;
      lost.push({ node, pos });
      return false;
    },
  );
  if (!lost.length) return tr;

  // WKWebView can hand ProseMirror an ordinary paragraph where the caret's
  // container used to be. Replay its inline content in the original paragraph
  // when the proposed change is exactly that flattening.
  const [outer] = lost;
  const target = tr.selection.$from;
  if (
    lost.length !== 1 ||
    !$from.sameParent($to) ||
    !tr.selection.empty ||
    !$from.parent.isTextblock ||
    target.parent.type !== $from.parent.type ||
    !$from.depth ||
    !target.depth ||
    target.before() !== outer.pos ||
    $from.start() <= outer.pos ||
    $from.end() >= outer.pos + outer.node.nodeSize
  )
    return null;
  const flat = view.state.tr.replaceWith(
    outer.pos,
    outer.pos + outer.node.nodeSize,
    target.parent,
  );
  if (!flat.doc.eq(tr.doc)) return null;
  const repaired = view.state.tr.replaceWith(
    $from.start(),
    $from.end(),
    target.parent.content,
  );
  const cursor = $from.start() + target.parentOffset;
  repaired.setSelection(TextSelection.create(repaired.doc, cursor));
  if (composition !== undefined) repaired.setMeta("composition", composition);
  if (tr.scrolledIntoView) repaired.scrollIntoView();
  return repaired;
}
