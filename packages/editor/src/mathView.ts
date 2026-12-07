import type { Node as ProseMirrorNode } from "prosemirror-model";
import { Plugin, PluginKey } from "prosemirror-state";
import type { EditorView, NodeView } from "prosemirror-view";
import { Decoration, DecorationSet } from "prosemirror-view";

type MathRenderResult = { html?: string; error?: string };
type KatexModule = {
  renderToString: (source: string, options: Record<string, unknown>) => string;
};

const MAX_RENDER_CACHE_ENTRIES = 256;
const renderCache = new Map<string, Promise<MathRenderResult>>();
let renderCalls = 0;
let cacheHits = 0;
let katexPromise: Promise<KatexModule> | undefined;
let stylesheetPromise: Promise<unknown> | undefined;

async function loadKatex() {
  if (!katexPromise) {
    // Vite bundles the stylesheet with the lazy math chunk. It is never
    // reached through the application's static startup graph.
    katexPromise = (async () => {
      try {
        stylesheetPromise ??= import("katex/dist/katex.min.css" as string);
        const [module] = await Promise.all([
          import("katex"),
          stylesheetPromise,
        ]);
        return (module.default ?? module) as KatexModule;
      } catch (error) {
        katexPromise = undefined;
        stylesheetPromise = undefined;
        throw error;
      }
    })();
  }
  return katexPromise;
}

export function clearMathRenderCache() {
  renderCache.clear();
  renderCalls = 0;
  cacheHits = 0;
}

export function mathRenderStats() {
  return { calls: renderCalls, cacheHits, entries: renderCache.size };
}

function renderMath(source: string, displayMode: boolean) {
  const key = `${displayMode ? "block" : "inline"}\u0000${source}`;
  const cached = renderCache.get(key);
  if (cached) {
    cacheHits += 1;
    renderCache.delete(key);
    renderCache.set(key, cached);
    return cached;
  }
  renderCalls += 1;
  const pending: Promise<MathRenderResult> = loadKatex()
    .then((katex) => ({
      html: katex.renderToString(source, {
        displayMode,
        throwOnError: true,
        trust: false,
        strict: "warn",
        output: "htmlAndMathml",
      }),
    }))
    .catch((reason) => ({
      error: reason instanceof Error ? reason.message : "公式语法错误",
    }))
    .then((result: MathRenderResult) => {
      if (result.error) renderCache.delete(key);
      return result;
    });
  renderCache.set(key, pending);
  while (renderCache.size > MAX_RENDER_CACHE_ENTRIES) {
    const oldest = renderCache.keys().next().value;
    if (oldest === undefined) break;
    renderCache.delete(oldest);
  }
  return pending;
}

function appendRendered(
  document: Document,
  host: HTMLElement,
  result: MathRenderResult,
  source: string,
) {
  host.replaceChildren();
  host.dataset.source = source;
  if (result.html) {
    const rendered = document.createElement("span");
    rendered.className = "lyo-math-rendered";
    rendered.innerHTML = result.html;
    host.append(rendered);
    host.removeAttribute("data-render-error");
    return;
  }
  host.dataset.renderError = "";
  const error = document.createElement("span");
  error.className = "lyo-math-error";
  error.setAttribute("role", "status");
  error.textContent = `公式语法错误：${result.error ?? "无法渲染"}`;
  host.append(error);
}

export function mathBlockView(
  initial: ProseMirrorNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  const document = view.dom.ownerDocument;
  const dom = document.createElement("div");
  dom.className = "lyo-math-block";
  dom.dataset.type = "math-block";
  dom.contentEditable = "false";
  const source = document.createElement("textarea");
  source.className = "lyo-math-block__source";
  source.setAttribute("aria-label", "公式源码");
  source.spellcheck = false;
  const preview = document.createElement("div");
  preview.className = "lyo-math-block__preview";
  preview.tabIndex = 0;
  preview.setAttribute("role", "button");
  preview.setAttribute("aria-label", "公式预览");
  dom.append(source, preview);

  let node = initial;
  let composing = false;
  let generation = 0;
  const syncSource = () => {
    dom.dataset.source = String(node.attrs.source ?? "");
    if (!composing) source.value = String(node.attrs.source ?? "");
  };
  const render = async () => {
    const sourceText = String(node.attrs.source ?? "");
    const version = ++generation;
    if (!sourceText.trim()) {
      preview.replaceChildren();
      return;
    }
    const result = await renderMath(sourceText, true);
    if (version !== generation) return;
    appendRendered(document, preview, result, sourceText);
  };
  const updateSource = () => {
    if (composing) return;
    const position = getPos();
    if (!view.editable || position === undefined) return;
    const current = view.state.doc.nodeAt(position);
    if (current?.type !== node.type || current.attrs.source === source.value)
      return;
    view.dispatch(
      view.state.tr.setNodeMarkup(position, undefined, {
        ...current.attrs,
        source: source.value,
      }),
    );
  };
  const updateVisibility = () => {
    const editing = view.editable && source === document.activeElement;
    dom.dataset.mode = editing ? "source" : "preview";
    source.hidden = !editing;
    preview.hidden = editing;
  };
  source.addEventListener("input", updateSource);
  source.addEventListener("compositionstart", () => {
    composing = true;
  });
  source.addEventListener("compositionend", () => {
    composing = false;
    updateSource();
  });
  source.addEventListener("focus", updateVisibility);
  source.addEventListener("blur", updateVisibility);
  source.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    source.blur();
    updateVisibility();
    preview.focus();
  });
  preview.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== "F2" && event.key !== " ")
      return;
    event.preventDefault();
    event.stopPropagation();
    enterEdit();
  });
  function enterEdit() {
    if (!view.editable) return;
    source.hidden = false;
    preview.hidden = true;
    dom.dataset.mode = "source";
    source.focus();
  }
  preview.addEventListener("click", (event) => {
    if (
      document.documentElement.dataset.platform === "android" ||
      (event as PointerEvent).pointerType === "touch" ||
      document.defaultView?.matchMedia?.("(hover: none)").matches
    )
      enterEdit();
  });
  dom.addEventListener("dblclick", enterEdit);
  syncSource();
  updateVisibility();
  void render();
  return {
    dom,
    update(next) {
      if (next.type !== node.type) return false;
      const changed = next.attrs.source !== node.attrs.source;
      node = next;
      syncSource();
      if (changed) void render();
      updateVisibility();
      return true;
    },
    stopEvent: (event) =>
      event.target === source ||
      (event.type === "keydown" && preview.contains(event.target as Node)),
    ignoreMutation: () => true,
    destroy() {
      generation += 1;
    },
  };
}

type InlineMathState = {
  decorations: DecorationSet;
  formulaSignature: string;
  activeKeys: Set<string>;
};

const inlineMathKey = new PluginKey<InlineMathState>("lyo-math-inline");

type InlineFormula = {
  from: number;
  to: number;
  source: string;
  occurrence: number;
  key: string;
  active: boolean;
};

function collectInlineFormulas(
  state: { doc: ProseMirrorNode; selection: { from: number; to: number } },
  editable: boolean,
) {
  const formulas: InlineFormula[] = [];
  const occurrences = new Map<string, number>();
  state.doc.descendants((node, pos) => {
    if (!node.isText) return;
    for (const mark of node.marks) {
      if (mark.type.name !== "math_inline") continue;
      const source = node.text ?? "";
      const occurrence = occurrences.get(source) ?? 0;
      occurrences.set(source, occurrence + 1);
      const key = `lyo-math-inline:${occurrence}:${source}`;
      formulas.push({
        from: pos,
        to: pos + node.nodeSize,
        source,
        occurrence,
        key,
        active:
          editable &&
          state.selection.from <= pos + node.nodeSize &&
          state.selection.to >= pos,
      });
      break;
    }
  });
  return formulas;
}

function formulaSignature(formulas: InlineFormula[]) {
  return formulas
    .map(({ source, occurrence }) => `${occurrence}\u0000${source}`)
    .join("\u0001");
}

function sameKeys(left: Set<string>, right: Set<string>) {
  if (left.size !== right.size) return false;
  for (const key of left) if (!right.has(key)) return false;
  return true;
}

function buildInlineDecorations(
  state: { doc: ProseMirrorNode; selection: { from: number; to: number } },
  editable: boolean,
  previous?: DecorationSet,
  ownerDocument: Document | undefined = globalThis.document,
) {
  const formulas = collectInlineFormulas(state, editable);
  const existing = new Map<string, Decoration>();
  previous?.find().forEach((decoration) => {
    const key = decoration.spec.key;
    if (typeof key === "string") existing.set(key, decoration);
  });
  const decorations: Decoration[] = [];
  for (const formula of formulas) {
    if (formula.active) continue;
    const oldWidget = existing.get(formula.key);
    if (
      oldWidget &&
      oldWidget.from === formula.from &&
      oldWidget.to === formula.from
    ) {
      decorations.push(oldWidget);
    } else {
      const element = ownerDocument?.createElement("span");
      if (!element) continue;
      element.className = "lyo-math-inline";
      element.setAttribute("contenteditable", "false");
      element.setAttribute("aria-label", "行内公式");
      element.textContent = "公式加载中…";
      void renderMath(formula.source, false).then((result) => {
        if (!element.isConnected) return;
        appendRendered(element.ownerDocument, element, result, formula.source);
      });
      decorations.push(
        Decoration.widget(formula.from, element, {
          side: -1,
          key: formula.key,
        }),
      );
    }
    decorations.push(
      Decoration.inline(formula.from, formula.to, {
        class: "lyo-math-inline-source",
        key: `lyo-math-inline-source:${formula.key}`,
      }),
    );
  }
  return {
    formulas,
    decorations: DecorationSet.create(state.doc, decorations),
  };
}

export function createMathInlinePlugin() {
  let currentView: EditorView | undefined;
  const plugin = new Plugin<InlineMathState>({
    key: inlineMathKey,
    state: {
      init: (_, state) => {
        const built = buildInlineDecorations(state, false);
        return {
          decorations: built.decorations,
          formulaSignature: formulaSignature(built.formulas),
          activeKeys: new Set(
            built.formulas
              .filter((item) => item.active)
              .map((item) => item.key),
          ),
        };
      },
      apply: (tr, previous, _oldState, nextState) => {
        const mapped = previous.decorations.map(tr.mapping, nextState.doc);
        const editable = currentView?.editable === true;
        const formulas = collectInlineFormulas(nextState, editable);
        const signature = formulaSignature(formulas);
        const activeKeys = new Set(
          formulas.filter((item) => item.active).map((item) => item.key),
        );
        const formulaChanged = signature !== previous.formulaSignature;
        const selectionChanged = !sameKeys(activeKeys, previous.activeKeys);
        const mappedWidgetCount = mapped
          .find()
          .filter((decoration) =>
            String(decoration.spec.key).startsWith("lyo-math-inline:"),
          ).length;
        if (
          !formulaChanged &&
          !selectionChanged &&
          mappedWidgetCount ===
            formulas.filter((item) => !item.active).length &&
          !tr.getMeta(inlineMathKey)
        ) {
          return { ...previous, decorations: mapped };
        }
        const built = buildInlineDecorations(
          nextState,
          editable,
          mapped,
          currentView?.dom.ownerDocument,
        );
        return {
          decorations: built.decorations,
          formulaSignature: formulaSignature(built.formulas),
          activeKeys: new Set(
            built.formulas
              .filter((item) => item.active)
              .map((item) => item.key),
          ),
        };
      },
    },
    props: {
      decorations: (state) =>
        inlineMathKey.getState(state)?.decorations ?? DecorationSet.empty,
    },
    view(view) {
      currentView = view;
      queueMicrotask(() => {
        if (currentView !== view || view.isDestroyed) return;
        view.dispatch(view.state.tr.setMeta(inlineMathKey, { refresh: true }));
      });
      return {
        update(next) {
          currentView = next;
        },
        destroy() {
          if (currentView === view) currentView = undefined;
        },
      };
    },
  });
  return plugin;
}
