import {
  Fragment,
  type Node as ProseMirrorNode,
  type ResolvedPos,
} from "prosemirror-model";
import {
  NodeSelection,
  type Selection,
  TextSelection,
} from "prosemirror-state";
import type { EditorView, NodeView } from "prosemirror-view";
import { createIconElement } from "./Icon";

function selectionInBlock(
  doc: ProseMirrorNode,
  block: ProseMirrorNode,
  pos: number,
  direction: -1 | 1,
): Selection | undefined {
  if (block.isTextblock)
    return TextSelection.create(
      doc,
      pos + 1 + (direction === -1 ? block.content.size : 0),
    );
  if (block.isAtom || (block.type.name === "toggle" && !block.attrs.open))
    return NodeSelection.isSelectable(block)
      ? NodeSelection.create(doc, pos)
      : undefined;
  const edge = direction === 1 ? block.firstChild : block.lastChild;
  if (edge)
    return selectionInBlock(
      doc,
      edge,
      pos + 1 + (direction === -1 ? block.content.size - edge.nodeSize : 0),
      direction,
    );
}

export function adjacentBlockSelection(
  boundary: ResolvedPos,
  direction: -1 | 1,
): Selection | undefined {
  const { doc } = boundary;
  let edge = boundary;
  for (let depth = boundary.depth; depth >= 0; depth -= 1) {
    const sibling = direction === 1 ? edge.nodeAfter : edge.nodeBefore;
    if (sibling) {
      const start = direction === 1 ? edge.pos : edge.pos - sibling.nodeSize;
      const selection = selectionInBlock(doc, sibling, start, direction);
      if (selection) return selection;
    }
    if (depth > 0)
      edge = doc.resolve(
        direction === 1 ? boundary.after(depth) : boundary.before(depth),
      );
  }
}

export function toggleView(
  initial: ProseMirrorNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  let node = initial;
  let composing = false;
  const dom = document.createElement("div");
  dom.dataset.type = "toggle";
  const header = document.createElement("div");
  header.className = "lyo-toggle__header";
  header.contentEditable = "false";
  const chevron = document.createElement("button");
  chevron.type = "button";
  chevron.contentEditable = "false";
  chevron.className = "lyo-toggle__chevron";
  chevron.append(createIconElement("triangle-right"));
  const summary = document.createElement("input");
  summary.className = "lyo-toggle__summary";
  summary.placeholder = "折叠标题";
  summary.setAttribute("aria-label", summary.placeholder);
  const contentDOM = document.createElement("div");
  contentDOM.className = "lyo-toggle__body";
  contentDOM.dataset.toggleBody = "";
  header.append(chevron, summary);
  dom.append(header, contentDOM);

  const render = () => {
    const open = Boolean(node.attrs.open);
    const title = node.attrs.summary ?? "";
    if (!composing && summary.value !== title) summary.value = title;
    if (title) dom.dataset.summary = title;
    else delete dom.dataset.summary;
    dom.dataset.open = String(open);
    summary.readOnly = !view.editable;
    chevron.setAttribute("aria-label", open ? "收起折叠块" : "展开折叠块");
    chevron.setAttribute("aria-expanded", String(open));
    contentDOM.hidden = !open;
  };
  const changeSummary = () => {
    const pos = getPos();
    if (!view.editable || pos === undefined) return;
    const title = summary.value || null;
    if (title !== node.attrs.summary)
      view.dispatch(view.state.tr.setNodeAttribute(pos, "summary", title));
  };
  summary.addEventListener("input", (event) => {
    if (!(event as InputEvent).isComposing) changeSummary();
  });
  summary.addEventListener("compositionstart", () => {
    composing = true;
  });
  summary.addEventListener("compositionend", () => {
    composing = false;
    changeSummary();
  });
  chevron.addEventListener("click", () => {
    const pos = getPos();
    if (pos === undefined) return;
    if (!view.editable) {
      contentDOM.hidden = !contentDOM.hidden;
      chevron.setAttribute("aria-expanded", String(!contentDOM.hidden));
      chevron.setAttribute(
        "aria-label",
        contentDOM.hidden ? "展开折叠块" : "收起折叠块",
      );
      return;
    }
    const tr = view.state.tr.setNodeAttribute(pos, "open", !node.attrs.open);
    const { from, to } = tr.selection;
    if (
      node.attrs.open &&
      ((from > pos && from < pos + node.nodeSize) ||
        (to > pos && to < pos + node.nodeSize))
    ) {
      tr.setSelection(NodeSelection.create(tr.doc, pos));
    }
    view.dispatch(tr);
  });
  summary.addEventListener("keydown", (event) => {
    if (
      composing ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    const pos = getPos();
    if (!view.editable || pos === undefined) return;
    const start = summary.selectionStart === 0 && summary.selectionEnd === 0;
    const end =
      summary.selectionStart === summary.value.length &&
      summary.selectionEnd === summary.value.length;
    const tr = view.state.tr;
    const { paragraph } = view.state.schema.nodes;
    if (event.key === "Enter") {
      if (!node.attrs.open) tr.setNodeAttribute(pos, "open", true);
      if (!node.firstChild?.isTextblock) tr.insert(pos + 1, paragraph.create());
      tr.setSelection(TextSelection.create(tr.doc, pos + 2));
    } else if (event.key === "Backspace" && start) {
      const $pos = tr.doc.resolve(pos);
      const title = summary.value;
      const content = Fragment.from(
        paragraph.create(
          null,
          title ? view.state.schema.text(title) : undefined,
        ),
      ).append(node.content);
      if (!$pos.parent.canReplace($pos.index(), $pos.index() + 1, content))
        return;
      tr.replaceWith(pos, pos + node.nodeSize, content);
      tr.setSelection(TextSelection.create(tr.doc, pos + 1));
    } else {
      const down =
        event.key === "ArrowDown" || (event.key === "ArrowRight" && end);
      const up =
        event.key === "ArrowUp" || (event.key === "ArrowLeft" && start);
      if (!down && !up) return;
      const boundary = down ? pos + node.nodeSize : pos;
      const $boundary = tr.doc.resolve(boundary);
      const selection =
        down && node.attrs.open && node.firstChild
          ? selectionInBlock(tr.doc, node.firstChild, pos + 1, 1)
          : adjacentBlockSelection($boundary, down ? 1 : -1);
      if (selection) tr.setSelection(selection);
      else if (
        down &&
        !node.attrs.open &&
        $boundary.parent.canReplaceWith(
          $boundary.index(),
          $boundary.index(),
          paragraph,
        )
      ) {
        tr.insert(boundary, paragraph.create());
        tr.setSelection(TextSelection.create(tr.doc, boundary + 1));
      } else {
        event.preventDefault();
        return;
      }
    }
    event.preventDefault();
    view.dispatch(tr.scrollIntoView());
    view.focus();
  });

  render();
  return {
    dom,
    contentDOM,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      render();
      return true;
    },
    stopEvent(event) {
      return event.target instanceof Node && header.contains(event.target);
    },
    ignoreMutation(mutation) {
      return (
        !contentDOM.contains(mutation.target) ||
        (mutation.type === "attributes" && mutation.target === contentDOM)
      );
    },
  };
}

export function focusToggleSummary(
  view: EditorView,
  position: number,
  atEnd = false,
): boolean {
  const dom = view.nodeDOM(position);
  if (!(dom instanceof HTMLElement)) return false;
  const summary = dom.querySelector<HTMLInputElement>(".lyo-toggle__summary");
  if (!summary) return false;
  summary.focus();
  if (atEnd)
    summary.setSelectionRange(summary.value.length, summary.value.length);
  return true;
}

export function returnToToggleSummary(view: EditorView): boolean {
  const { empty, $from } = view.state.selection;
  if (
    !empty ||
    $from.depth < 2 ||
    $from.parent.type.name !== "paragraph" ||
    $from.parent.content.size ||
    $from.index($from.depth - 1) !== 0 ||
    $from.node($from.depth - 1).type.name !== "toggle"
  )
    return false;
  return focusToggleSummary(view, $from.before($from.depth - 1), true);
}
