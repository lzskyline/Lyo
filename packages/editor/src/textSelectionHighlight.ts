import { Plugin, TextSelection } from "prosemirror-state";

export function createTextSelectionHighlight(): Plugin {
  return new Plugin({
    props: {
      attributes(state): Record<string, string> {
        const { selection } = state;
        return typeof Highlight !== "undefined" &&
          globalThis.CSS?.highlights &&
          selection instanceof TextSelection &&
          !selection.$from.sameParent(selection.$to)
          ? { "data-text-selection": "true" }
          : {};
      },
    },
    view(view) {
      const document = view.dom.ownerDocument;
      const registry = document.defaultView?.CSS?.highlights;
      const HighlightType = document.defaultView?.Highlight;
      if (!registry || !HighlightType) return {};
      const name = "lyo-text-selection";
      const highlight = new HighlightType();
      const clear = () => {
        if (registry.get(name) === highlight) registry.delete(name);
      };
      const update = () => {
        clear();
        const selection = document.getSelection();
        if (
          !view.dom.hasAttribute("data-text-selection") ||
          !selection?.rangeCount ||
          selection.isCollapsed ||
          !view.dom.contains(selection.anchorNode) ||
          !view.dom.contains(selection.focusNode)
        )
          return;
        const range = selection.getRangeAt(0);
        const walker = document.createTreeWalker(
          range.commonAncestorContainer,
          NodeFilter.SHOW_TEXT,
        );
        highlight.clear();
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (
            !range.intersectsNode(node) ||
            node.parentElement?.closest('[contenteditable="false"]')
          )
            continue;
          const text = document.createRange();
          text.selectNodeContents(node);
          if (node === range.startContainer)
            text.setStart(node, range.startOffset);
          if (node === range.endContainer) text.setEnd(node, range.endOffset);
          if (!text.collapsed) highlight.add(text);
        }
        registry.set(name, highlight);
      };
      document.addEventListener("selectionchange", update);
      return {
        update,
        destroy() {
          document.removeEventListener("selectionchange", update);
          clear();
        },
      };
    },
  });
}
