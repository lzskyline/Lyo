import type { Node as ProseMirrorNode } from "prosemirror-model";
import { Plugin, PluginKey } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import { languageLoaders, normalizeLanguage } from "./languages";

const MAX_CODE_LENGTH = 50_000;
const key = new PluginKey<DecorationSet>("lyo-highlight");
type Grammar = keyof typeof languageLoaders;

const roles: Record<string, string> = {
  keyword: "keyword",
  literal: "keyword",
  built_in: "type",
  string: "string",
  regexp: "string",
  comment: "comment",
  quote: "comment",
  number: "number",
  title: "function",
  function: "function",
  type: "type",
  class: "type",
  tag: "tag",
  name: "tag",
  attr: "attr",
  attribute: "attr",
  variable: "variable",
  params: "variable",
  property: "variable",
  meta: "meta",
  symbol: "meta",
  section: "meta",
  bullet: "meta",
  addition: "inserted",
  deletion: "deleted",
};

export function createHighlightPlugin(): Plugin<DecorationSet> {
  let core: ReturnType<typeof import("lowlight")["createLowlight"]> | undefined;
  const pending = new Set<Grammar>();
  let composing = false;
  let refreshPending = false;
  type Span = { from: number; to: number; role: string };
  const cache = new WeakMap<ProseMirrorNode, Span[]>();
  const grammarFor = (node: ProseMirrorNode): Grammar | undefined => {
    if (
      node.type.name !== "code_block" ||
      !node.content.size ||
      node.content.size > MAX_CODE_LENGTH
    )
      return undefined;
    const language = normalizeLanguage(node.attrs.language);
    return language && language !== "plaintext" ? language : undefined;
  };

  const calculate = (doc: ProseMirrorNode, previous = DecorationSet.empty) => {
    const retained = new Set<number>();
    const stale = previous.find().filter((decoration) => {
      const $from = doc.resolve(decoration.from);
      if ($from.parent !== decoration.spec.block) return true;
      retained.add($from.start());
      return false;
    });
    const additions: Decoration[] = [];
    doc.descendants((node, pos) => {
      const grammar = grammarFor(node);
      if (!grammar || !core?.registered(grammar) || retained.has(pos + 1))
        return;
      let decorations = cache.get(node);
      if (!decorations) {
        decorations = [];
        try {
          const ast = core.highlight(grammar, node.textContent);
          let offset = 0;
          const walk = (
            child: (typeof ast.children)[number],
            inherited?: string,
          ) => {
            if (child.type === "text") {
              const start = offset;
              offset += child.value.length;
              if (inherited && offset > start)
                decorations?.push({ from: start, to: offset, role: inherited });
            } else if (child.type === "element") {
              const classes = child.properties.className;
              const role = Array.isArray(classes)
                ? classes.includes("class_")
                  ? "type"
                  : classes
                      .map((name) => roles[String(name).replace(/^hljs-/, "")])
                      .find(Boolean)
                : undefined;
              for (const nested of child.children)
                walk(nested, role ?? inherited);
            }
          };
          for (const child of ast.children) walk(child);
        } catch {
          // An unsupported construct can still be edited as plain text.
          decorations = [];
        }
        cache.set(node, decorations);
      }
      for (const decoration of decorations) {
        additions.push(
          Decoration.inline(
            pos + 1 + decoration.from,
            pos + 1 + decoration.to,
            { class: `lyo-tok-${decoration.role}` },
            { block: node },
          ),
        );
      }
      return false;
    });
    return previous.remove(stale).add(doc, additions);
  };

  return new Plugin({
    key,
    state: {
      init: (_, state) => calculate(state.doc),
      apply(tr, previous) {
        if (!tr.docChanged && !tr.getMeta(key)) return previous;
        const mapped = tr.docChanged
          ? previous.map(tr.mapping, tr.doc)
          : previous;
        if (composing) {
          refreshPending = true;
          return mapped;
        }
        return calculate(tr.doc, mapped);
      },
    },
    props: {
      decorations: (state) => key.getState(state),
    },
    view(view) {
      let destroyed = false;
      const refresh = () => {
        if (destroyed) return;
        if (view.composing || composing) {
          refreshPending = true;
          return;
        }
        refreshPending = false;
        view.dispatch(view.state.tr.setMeta(key, true));
      };
      let corePromise: Promise<NonNullable<typeof core>> | undefined;
      const loadLanguages = () => {
        view.state.doc.descendants((node) => {
          const grammar = grammarFor(node);
          if (!grammar || pending.has(grammar) || core?.registered(grammar))
            return;
          pending.add(grammar);
          corePromise ??= import("lowlight").then(({ createLowlight }) =>
            createLowlight(),
          );
          void Promise.all([corePromise, languageLoaders[grammar]()]).then(
            ([engine, language]) => {
              core = engine;
              core.register(grammar, language.default);
              pending.delete(grammar);
              refresh();
            },
            () => {
              // Leave the grammar in plain text if its local chunk cannot load.
            },
          );
          return false;
        });
      };
      let compositionTimer: ReturnType<typeof setTimeout>;
      const compositionStart = () => {
        clearTimeout(compositionTimer);
        composing = true;
      };
      const compositionEnd = () => {
        clearTimeout(compositionTimer);
        compositionTimer = setTimeout(() => {
          composing = false;
          if (refreshPending) refresh();
        }, 0);
      };
      view.dom.addEventListener("compositionstart", compositionStart);
      view.dom.addEventListener("compositionend", compositionEnd);
      loadLanguages();
      return {
        update: (current, previous) => {
          if (current.state.doc !== previous.doc) loadLanguages();
        },
        destroy() {
          destroyed = true;
          clearTimeout(compositionTimer);
          view.dom.removeEventListener("compositionstart", compositionStart);
          view.dom.removeEventListener("compositionend", compositionEnd);
        },
      };
    },
  });
}
