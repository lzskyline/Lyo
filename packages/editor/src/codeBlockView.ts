import type { Node as ProseMirrorNode } from "prosemirror-model";
import type { EditorView, NodeView } from "prosemirror-view";
import { watchFloating } from "./floating";
import { languages, normalizeLanguage } from "./highlight/languages";

export function disableTextCorrection(element: HTMLElement): void {
  for (const [name, value] of Object.entries({
    spellcheck: "false",
    autocorrect: "off",
    autocapitalize: "off",
    autocomplete: "off",
    translate: "no",
    "data-gramm": "false",
  }))
    element.setAttribute(name, value);
}

export function controlButton(
  document: Document,
  label: string,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  return button;
}

export function copyButton(
  document: Document,
  label: string,
  getText: () => string,
) {
  const button = controlButton(document, label);
  button.setAttribute("aria-label", label);
  let timer: ReturnType<typeof setTimeout>;
  let destroyed = false;
  button.addEventListener("click", async () => {
    try {
      const clipboard = document.defaultView?.navigator.clipboard;
      if (!clipboard) return;
      await clipboard.writeText(getText());
      if (destroyed) return;
      button.textContent = "✓";
      clearTimeout(timer);
      timer = setTimeout(() => {
        button.textContent = label;
      }, 1200);
    } catch {
      button.textContent = label;
    }
  });
  return {
    button,
    destroy() {
      destroyed = true;
      clearTimeout(timer);
    },
  };
}

export function anchoredMenu(
  anchor: HTMLButtonElement,
  menu: HTMLElement,
  boundary: HTMLElement,
  focusOnOpen: () => HTMLElement | null,
  canOpen = () => true,
) {
  const document = anchor.ownerDocument;
  let stopPosition: (() => void) | undefined;
  anchor.setAttribute("aria-haspopup", "menu");
  anchor.setAttribute("aria-expanded", "false");
  const close = () => {
    stopPosition?.();
    stopPosition = undefined;
    menu.remove();
    anchor.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside);
  };
  const outside = (event: PointerEvent) => {
    if (
      event.target instanceof Node &&
      !menu.contains(event.target) &&
      !anchor.contains(event.target)
    )
      close();
  };
  anchor.addEventListener("click", () => {
    if (menu.isConnected) {
      close();
      return;
    }
    if (!canOpen()) return;
    anchor.after(menu);
    menu.style.visibility = "hidden";
    anchor.setAttribute("aria-expanded", "true");
    stopPosition = watchFloating(
      menu,
      boundary,
      () => anchor.getBoundingClientRect(),
      "bottom-start",
      ["top-start"],
    );
    document.addEventListener("pointerdown", outside);
    focusOnOpen()?.focus();
  });
  menu.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      event.preventDefault();
      close();
      anchor.focus();
      return;
    }
    if (
      event.target instanceof HTMLInputElement ||
      !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)
    )
      return;
    const items = [
      ...menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
    ];
    if (!items.length) return;
    event.preventDefault();
    const active = document.activeElement;
    const index =
      active instanceof HTMLButtonElement ? items.indexOf(active) : -1;
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : (index + (event.key === "ArrowUp" ? -1 : 1) + items.length) %
            items.length;
    items[next]?.focus();
  });
  return close;
}

export function codeBlockView(
  initial: ProseMirrorNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  const document = view.dom.ownerDocument;
  const dom = document.createElement("div");
  dom.className = "lyo-code";
  const head = document.createElement("header");
  head.className = "lyo-code__head";
  head.contentEditable = "false";
  const languageButton = controlButton(document, "");
  languageButton.setAttribute("aria-label", "代码语言");
  const actions = document.createElement("div");
  actions.className = "lyo-code__actions";
  const wrap = controlButton(document, "自动换行");
  const copy = copyButton(document, "复制", () => node.textContent);
  actions.append(wrap, copy.button);
  head.append(languageButton, actions);

  const pre = document.createElement("pre");
  const contentDOM = document.createElement("code");
  disableTextCorrection(pre);
  disableTextCorrection(contentDOM);
  pre.append(contentDOM);
  dom.append(head, pre);

  let node = initial;
  const updateAttrs = (attrs: Record<string, unknown>) => {
    const position = getPos();
    if (position === undefined || !view.editable) return;
    const latest = view.state.doc.nodeAt(position);
    if (latest?.type === node.type)
      view.dispatch(
        view.state.tr.setNodeMarkup(position, undefined, {
          ...latest.attrs,
          ...attrs,
        }),
      );
    view.focus();
  };
  const updateControls = () => {
    const language = normalizeLanguage(node.attrs.language);
    languageButton.textContent = `${language ? languages[language] : node.attrs.language || languages.plaintext} ▾`;
    wrap.setAttribute("aria-pressed", String(Boolean(node.attrs.wrap)));
    pre.dataset.wrap = String(Boolean(node.attrs.wrap));
    if (node.attrs.language) pre.dataset.language = node.attrs.language;
    else delete pre.dataset.language;
  };

  const menu = document.createElement("div");
  menu.className = "lyo-menu lyo-menu--compact";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "选择代码语言");
  const search = document.createElement("input");
  search.type = "search";
  search.placeholder = "搜索语言";
  search.setAttribute("aria-label", "搜索语言");
  const choices = document.createElement("div");
  menu.append(search, choices);
  const renderChoices = () => {
    const query = search.value.trim().toLowerCase();
    const alias = normalizeLanguage(query);
    choices.replaceChildren();
    for (const [id, label] of Object.entries(languages)) {
      if (
        query &&
        alias !== id &&
        !id.includes(query) &&
        !label.toLowerCase().includes(query)
      )
        continue;
      const button = controlButton(document, label);
      button.setAttribute("role", "menuitemradio");
      const selected =
        id === (normalizeLanguage(node.attrs.language) ?? "plaintext");
      button.setAttribute("aria-checked", String(selected));
      if (selected) button.append(" ✓");
      button.addEventListener("click", () => {
        closeMenu();
        updateAttrs({ language: id });
      });
      choices.append(button);
    }
  };
  const closeMenu = anchoredMenu(
    languageButton,
    menu,
    view.dom,
    () => {
      search.value = "";
      renderChoices();
      return search;
    },
    () => view.editable,
  );
  search.addEventListener("input", renderChoices);
  search.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      choices.querySelector("button")?.focus();
    } else if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      choices.querySelector("button")?.click();
    }
  });
  wrap.addEventListener("click", () => updateAttrs({ wrap: !node.attrs.wrap }));
  head.addEventListener("mousedown", (event) => {
    if (event.target instanceof HTMLButtonElement) event.preventDefault();
  });
  contentDOM.addEventListener("beforeinput", (event) => {
    if (event.inputType === "insertReplacementText") event.preventDefault();
  });
  updateControls();
  return {
    dom,
    contentDOM,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      updateControls();
      return true;
    },
    stopEvent: (event) =>
      event.target instanceof Node && head.contains(event.target),
    ignoreMutation: (mutation) =>
      mutation.type !== "selection" && !contentDOM.contains(mutation.target),
    destroy() {
      closeMenu();
      copy.destroy();
    },
  };
}
