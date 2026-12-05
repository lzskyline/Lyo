/** @vitest-environment jsdom */

import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "../apps/lyo-app/node_modules/react";
import { createRoot } from "../apps/lyo-app/node_modules/react-dom/client";
import { iconPaths } from "../packages/design-tokens/src/icons";
import { updateLoroToPmState } from "../packages/editor/node_modules/loro-prosemirror";
import { GapCursor } from "../packages/editor/node_modules/prosemirror-gapcursor";
import {
  DOMParser,
  DOMSerializer,
  type Node as ProseMirrorNode,
} from "../packages/editor/node_modules/prosemirror-model";
import {
  NodeSelection,
  type Transaction,
} from "../packages/editor/node_modules/prosemirror-state";
import { CellSelection } from "../packages/editor/node_modules/prosemirror-tables";
import { EditorView } from "../packages/editor/node_modules/prosemirror-view";
import {
  convertBlock,
  convertBlockTransaction,
  convertBlockTransactionAtPos,
  copyBlockLinkAtPos,
  deleteBlock,
  deleteBlockTransactionAtPos,
  duplicateBlock,
  duplicateBlockTransactionAtPos,
  insertBlockTransactionAtPos,
  moveBlock,
  moveBlockTransaction,
  moveBlockTransactionAtPos,
  setBlockSemanticColorTransaction,
  setBlockSemanticColorTransactionAtPos,
} from "../packages/editor/src/blockActions";
import {
  blockHandleLeaveDelay,
  blockHandlePosition,
  blockHandleTargetAtY,
  blockIndexAtY,
  hoveredBlockHandlePosition,
  listItemHandlePosition,
} from "../packages/editor/src/blockHandle";
import { stripCodeBlockMarks } from "../packages/editor/src/codeBlockContent";
import {
  codeCaretEligible,
  codeCaretSide,
  watchCodeCaretPosition,
} from "../packages/editor/src/codeCaret";
import {
  clamp,
  computePosition,
  placeAbove,
  type Rect,
  safeCoords,
  visibleBoundary,
  watchFloating,
} from "../packages/editor/src/floating";
import {
  createLoroPlugins,
  createLoroSession,
  EditorState,
  LyoEditor,
  type LyoEditorProps,
  TextSelection,
} from "../packages/editor/src/index";
import {
  createMarkdownInputRulesPlugin,
  ImeInputRuleGuard,
  isImeComposing,
  markdownInputRules,
  parseMarkdown,
} from "../packages/editor/src/inputRules";
import {
  createEditorKeymap,
  readKeyMatrix,
  runKeyAction,
} from "../packages/editor/src/keymap";
import { tableColorPanelPosition } from "../packages/editor/src/LyoEditor";
import {
  normalizeMarkdownPaste,
  pasteMarkdown,
} from "../packages/editor/src/markdownPaste";
import {
  clearMathRenderCache,
  createMathInlinePlugin,
  mathBlockView,
  mathRenderStats,
} from "../packages/editor/src/mathView";
import {
  insertPageMention,
  parseMentionQuery,
} from "../packages/editor/src/mentions";
import {
  editorSchema,
  normalizeSemanticColor,
  parseDocumentJson,
} from "../packages/editor/src/schema";
import {
  createSlashMenuPlugin,
  executeSlashCommand,
  filterSlashMenu,
  type MenuTrigger,
  visibleSlashMenu,
} from "../packages/editor/src/slashMenu";
import { InMemoryHostBridge } from "../packages/host-bridge/src";

describe("F-046 block layout controls", () => {
  it("AC-046-01 stores image width presets and alignment through DOM round-trip", () => {
    const image = editorSchema.nodes.image.create({
      src: "cas:test",
      alt: "示意图",
      width: null,
      widthPercent: 75,
      align: "right",
      caption: null,
    });
    const dom = DOMSerializer.fromSchema(editorSchema).serializeNode(image);
    expect(dom.nodeName).toBe("FIGURE");
    expect((dom as HTMLElement).dataset.widthPercent).toBe("75");
    expect((dom as HTMLElement).dataset.align).toBe("right");
    expect(dom.querySelector("img")?.getAttribute("src")).toBe("cas:test");
    const wrapper = document.createElement("div");
    wrapper.append(dom);
    const parsed = DOMParser.fromSchema(editorSchema).parse(wrapper);
    expect(parsed.firstChild?.attrs.widthPercent).toBe(75);
    expect(parsed.firstChild?.attrs.align).toBe("right");
  });

  it("AC-046-02 emits a real figure caption and omits an empty caption", () => {
    const withCaption = editorSchema.nodes.image.create({
      src: "cas:test",
      caption: "架构图",
    });
    const withDom =
      DOMSerializer.fromSchema(editorSchema).serializeNode(withCaption);
    expect(withDom.querySelector("figcaption")?.textContent).toBe("架构图");
    const withoutDom = DOMSerializer.fromSchema(editorSchema).serializeNode(
      editorSchema.nodes.image.create({ src: "cas:test", caption: null }),
    );
    expect(withoutDom.querySelector("figcaption")).toBeNull();
    // 复制再粘贴：图注只能回到 attrs，不能额外变成一个段落。
    const wrapper = document.createElement("div");
    wrapper.append(withDom.cloneNode(true));
    const parsed = DOMParser.fromSchema(editorSchema).parse(wrapper);
    expect(parsed.childCount).toBe(1);
    expect(parsed.firstChild?.type.name).toBe("image");
    expect(parsed.firstChild?.attrs.caption).toBe("架构图");
  });

  it("AC-046-03 persists table colwidth and installs the resizing plugin", () => {
    const cell = editorSchema.nodes.table_cell.create(
      { colspan: 2, rowspan: 1, colwidth: [120, 240], background: "default" },
      editorSchema.nodes.paragraph.create(),
    );
    const dom = DOMSerializer.fromSchema(editorSchema).serializeNode(cell);
    expect((dom as HTMLElement).dataset.colwidth).toBe("120,240");
    const plugins = createLoroPlugins(createLoroSession());
    expect(
      plugins.some((plugin) => plugin.key.includes("ColumnResizing")),
    ).toBe(true);
  });

  it("AC-046-05 keeps the schema additive for layout attrs", async () => {
    const schema = JSON.parse(
      readFileSync(resolve("packages/doc-schema/schema.json"), "utf8"),
    ) as { nodes: Record<string, { attrs?: Record<string, unknown> }> };
    expect(schema.nodes.image.attrs).toEqual(
      expect.objectContaining({
        widthPercent: expect.any(Object),
        align: expect.any(Object),
        caption: expect.any(Object),
      }),
    );
    expect(schema.nodes.table_cell.attrs).toHaveProperty("colwidth");
    expect(schema.nodes.table_header.attrs).toHaveProperty("colwidth");
  });
});

// AC-005-01: schema coverage, constrained colors, unknown preservation, read-only contract.
describe("F-005 AC-005-01 schema", () => {
  it("covers generated nodes and marks", async () => {
    const { nodeNames, markNames } = await import(
      "../packages/doc-schema/src/generated/schema"
    );
    expect(Object.keys(editorSchema.nodes)).toEqual(
      expect.arrayContaining(nodeNames),
    );
    expect(Object.keys(editorSchema.marks)).toEqual(
      expect.arrayContaining(markNames),
    );
    expect(normalizeSemanticColor("not-a-color")).toBe("default");
    expect(normalizeSemanticColor("blue")).toBe("blue");
  });

  it("maps unknown nodes without dropping the raw payload", () => {
    const doc = parseDocumentJson({
      type: "doc",
      content: [
        {
          type: "future_widget",
          attrs: { version: 7 },
          payload: { opaque: true },
        },
      ],
    });
    expect(doc.firstChild?.type.name).toBe("unknown_block");
    expect(doc.firstChild?.attrs.original_type).toBe("future_widget");
    expect(doc.firstChild?.attrs.raw).toContain("opaque");
  });
});

// AC-005-02: markdown input rules and structured paste.
describe("F-005 AC-005-02 markdown", () => {
  it("structures block and inline markdown", () => {
    const doc = parseMarkdown(
      "# 标题\n\n- 项目\n- [x] 完成\n\n**粗体** *斜体* ~~删~~ `码` $x$",
    );
    expect(doc.child(0).type.name).toBe("heading");
    expect(doc.child(1).type.name).toBe("bullet_list");
    expect(doc.textContent).toContain("粗体");
    expect(doc.toJSON()).toMatchObject({ type: "doc" });
  });

  it("AC-039-01 nests indented list items, tasks and ordered lists inside their parent item", () => {
    const doc = parseMarkdown(
      [
        "- 一级 A",
        "  - 二级 A1",
        "    - 三级 A1a",
        "  - 二级 A2",
        "- 一级 B",
        "",
        "1. 有序一",
        "   1. 嵌套有序",
        "",
        "- [ ] 待办",
        "  - [x] 嵌套待办",
        "",
        "- 尾项",
        "  续行段落",
      ].join("\n"),
    );
    doc.check();
    expect(doc.content.content.map((node) => node.type.name)).toEqual([
      "bullet_list",
      "ordered_list",
      "task_list",
      "bullet_list",
    ]);
    const [bullets, ordered, tasks, tail] = doc.content.content;
    expect(bullets?.childCount).toBe(2);
    expect(bullets?.child(0).child(0).textContent).toBe("一级 A");
    expect(bullets?.child(0).child(1).type.name).toBe("bullet_list");
    expect(bullets?.child(0).child(1).childCount).toBe(2);
    expect(bullets?.child(0).child(1).child(0).child(1).type.name).toBe(
      "bullet_list",
    );
    expect(
      bullets?.child(0).child(1).child(0).child(1).child(0).textContent,
    ).toBe("三级 A1a");
    expect(bullets?.child(1).childCount).toBe(1);
    expect(ordered?.attrs.order).toBe(1);
    expect(ordered?.child(0).child(1).type.name).toBe("ordered_list");
    expect(ordered?.child(0).child(1).attrs.order).toBe(1);
    expect(tasks?.child(0).attrs.checked).toBe(false);
    expect(tasks?.child(0).child(1).type.name).toBe("task_list");
    expect(tasks?.child(0).child(1).child(0).attrs.checked).toBe(true);
    expect(tail?.child(0).childCount).toBe(2);
    expect(tail?.child(0).child(1).type.name).toBe("paragraph");
  });

  it("AC-039-01 keeps sibling lists of different kinds apart", () => {
    const doc = parseMarkdown("- 项目\n- [x] 完成\n1. 有序");
    expect(doc.content.content.map((node) => node.type.name)).toEqual([
      "bullet_list",
      "task_list",
      "ordered_list",
    ]);
  });

  it("AC-023-01 parses GFM tables with aligned separators, inline marks, escapes and uneven data rows", () => {
    const doc = pasteMarkdown(
      [
        "标题 | **列名** | `列码`",
        ":--- | :--: | ---: | ---",
        String.raw`| a\|b |`,
        "x | y | z | ignored",
        "下一个段落",
        "| 单列 |",
        "| --- |",
      ].join("\n"),
    );
    doc.check();
    expect(doc.childCount).toBe(3);
    const table = doc.child(0);
    expect(table.type.name).toBe("table");
    const header = table.child(0);
    expect(header.type.name).toBe("table_row");
    expect(header.content.content.map((cell) => cell.type.name)).toEqual([
      "table_header",
      "table_header",
      "table_header",
    ]);
    expect(header.child(1).firstChild?.firstChild?.marks[0]?.type.name).toBe(
      "bold",
    );
    expect(header.child(2).firstChild?.firstChild?.marks[0]?.type.name).toBe(
      "code",
    );
    expect(
      table
        .child(1)
        .content.content.map((cell) => [cell.type.name, cell.textContent]),
    ).toEqual([
      ["table_cell", "a|b"],
      ["table_cell", ""],
      ["table_cell", ""],
    ]);
    expect(
      table.child(2).content.content.map((cell) => cell.textContent),
    ).toEqual(["x", "y", "z"]);
    expect(doc.child(1).textContent).toBe("下一个段落");
    expect(doc.child(2).childCount).toBe(1);
  });

  it("AC-023-01 preserves literal pipes and fenced code and accepts long cells", () => {
    const fencedText = "| a | b |\n| --- | --- |\n\n\n| x | y |";
    const doc = parseMarkdown(
      `a | b\n| --- | invalid |\n\n| --- | --- |\n\n~~~text\n${fencedText}\n~~~`,
    );
    expect(doc.content.content.map((node) => node.type.name)).toEqual([
      "paragraph",
      "paragraph",
      "paragraph",
      "code_block",
    ]);
    expect(doc.firstChild?.textContent).toBe("a | b");
    expect(doc.lastChild?.textContent).toBe(fencedText);
    const wide = "a | ".repeat(150_000);
    expect(() =>
      parseMarkdown(`a | b\n--- | ---\n${wide}`).check(),
    ).not.toThrow();
  });

  it("folds consecutive empty paragraphs on paste", () => {
    const result = normalizeMarkdownPaste("a\n\n\n\n b");
    expect(result).not.toContain("\n\n\n");
    expect(result).toContain("a");
  });

  it("suppresses rules during IME composition", () => {
    const guard = new ImeInputRuleGuard();
    guard.compositionStart();
    expect(isImeComposing()).toBe(false);
    expect(guard.shouldRun()).toBe(false);
    guard.compositionEnd();
    expect(guard.shouldRun()).toBe(true);
    expect(markdownInputRules().length).toBeGreaterThan(0);
  });
});

// AC-005-03: deterministic data-driven key matrix.
describe("F-005 AC-005-03 key matrix", () => {
  it("contains and executes every fixture case", async () => {
    const cases = readKeyMatrix();
    expect(cases).toHaveLength(37);
    for (const testCase of cases) {
      if (testCase.expected.focus) {
        const mounted = mountLyoEditor({
          docId: testCase.id,
          initialSnapshot: testCase.doc.toJSON(),
        });
        await hydrate();
        const view = mounted.view();
        const summary = view.dom.querySelector<HTMLInputElement>(
          ".lyo-toggle__summary",
        );
        if (!summary) throw new Error("Missing toggle summary");
        const target =
          testCase.expected.focus === "summary" ? view.dom : summary;
        const doc = view.state.doc;
        act(() => {
          target.focus();
          target.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: testCase.key,
              bubbles: true,
              cancelable: true,
            }),
          );
        });
        expect(document.activeElement, testCase.id).toBe(
          testCase.expected.focus === "summary" ? summary : view.dom,
        );
        expect(!view.state.doc.eq(doc), testCase.id).toBe(
          testCase.expected.changed,
        );
        continue;
      }
      let state = EditorState.create({
        schema: editorSchema,
        doc: testCase.doc,
      });
      const start = testCase.previous
        ? 2 + testCase.doc.child(0).child(0).nodeSize
        : state.selection.from;
      const size = state.doc.resolve(start).parent.content.size;
      const offset =
        testCase.position === "end"
          ? size
          : testCase.position === "middle"
            ? Math.floor(size / 2)
            : 0;
      state = state.apply(
        state.tr.setSelection(
          TextSelection.create(
            state.doc,
            start + offset,
            start + (testCase.position === "selected" ? 1 : offset),
          ),
        ),
      );
      let changed = false;
      expect(
        runKeyAction(testCase.key, state, (transaction) => {
          changed = transaction.docChanged;
          state = state.apply(transaction);
        }),
      ).toBe(true);
      expect(changed, testCase.id).toBe(testCase.expected.changed ?? true);
      expect(() => state.doc.check()).not.toThrow();
      const first = state.doc.firstChild;
      if (testCase.expected.block === "paragraph" || testCase.expected.listExit)
        expect(first?.type.name).toBe("paragraph");
      if (testCase.expected.block && !testCase.expected.listExit)
        expect(first?.type.name).toBe(testCase.expected.block);
      if (testCase.expected.sibling)
        expect(state.doc.maybeChild(1)?.type.name).toBe(
          testCase.expected.sibling,
        );
      if (testCase.expected.childCount !== undefined)
        expect(first?.childCount).toBe(testCase.expected.childCount);
      if (testCase.expected.text !== undefined)
        expect(first?.textContent).toBe(testCase.expected.text);
      if (testCase.expected.nextBlock) {
        let foundNext = false;
        state.doc.descendants((node) => {
          if (node.type.name === testCase.expected.nextBlock) foundNext = true;
        });
        expect(foundNext).toBe(true);
      }
      for (const type of testCase.expected.contains ?? []) {
        if (type === "newline") expect(state.doc.textContent).toContain("\n");
        else if (type === "indent-removed")
          expect(state.doc.textContent).not.toContain("  ");
        else if (type.startsWith("indent"))
          expect(state.doc.textContent).toContain("  ");
        else {
          let found = false;
          state.doc.descendants((node) => {
            if (node.type.name === type) found = true;
          });
          expect(found).toBe(true);
        }
      }
    }
  });

  it("creates soft breaks and exits empty lists", () => {
    const doc = editorSchema.nodeFromJSON({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }],
    });
    let state = EditorState.create({
      schema: editorSchema,
      doc,
      selection: TextSelection.create(doc, 2),
    });
    expect(
      runKeyAction("Shift-Enter", state, (tr) => {
        state = state.apply(tr);
      }),
    ).toBe(true);
    expect(state.doc.textContent).toContain("x");
    expect(createEditorKeymap()).toBeDefined();
  });
});

// AC-005-04: IME queue and local undo are kept separate from input rules.
describe("F-005 AC-005-04 IME", () => {
  it("exposes a composition guard that batches remote updates", () => {
    const guard = new ImeInputRuleGuard();
    guard.compositionStart();
    guard.queueRemote(new Uint8Array([1]));
    guard.queueRemote(new Uint8Array([2]));
    expect(guard.pendingRemoteCount()).toBe(2);
    expect(guard.compositionEnd()).toEqual([
      new Uint8Array([1]),
      new Uint8Array([2]),
    ]);
  });
});

// AC-005-05: slash search, mentions, block actions and toolbar operations.
describe("F-005 AC-005-05 interactions", () => {
  it("searches slash commands by pinyin initials", () => {
    expect(filterSlashMenu("bg").some((item) => item.type === "table")).toBe(
      true,
    );
    expect(
      filterSlashMenu("dm").some((item) => item.type === "code_block"),
    ).toBe(true);
    expect(
      filterSlashMenu("pu").some(
        (item) => item.type === "diagram" && item.engine === "plantuml",
      ),
    ).toBe(true);
  });

  it("parses and inserts page mentions", () => {
    expect(parseMentionQuery("[[项目#设计")).toEqual({
      query: "项目",
      heading: "设计",
      trigger: "[[",
    });
    const state = EditorState.create({ schema: editorSchema });
    const tr = insertPageMention(state.tr, 1, { pageId: "p1", label: "项目" });
    expect(tr.doc.firstChild?.firstChild?.marks[0]?.type.name).toBe(
      "page_mention",
    );
  });

  it("supports block conversion, duplication, movement and deletion", () => {
    const state = EditorState.create({ schema: editorSchema });
    expect(convertBlock(state, 0, "heading").doc.firstChild?.type.name).toBe(
      "heading",
    );
    expect(duplicateBlock(state, 0).doc.childCount).toBe(2);
    expect(moveBlock(duplicateBlock(state, 0), 0, 1).doc.childCount).toBe(2);
    expect(deleteBlock(duplicateBlock(state, 0), 1).doc.childCount).toBe(1);
  });
});

function typeText(view: EditorView, text: string) {
  for (const character of text) {
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (input) =>
      input(view, from, to, character, () =>
        view.state.tr.insertText(character),
      ),
    );
    if (!handled) view.dispatch(view.state.tr.insertText(character));
  }
}

function press(view: EditorView, key: string, options?: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...options,
  });
  view.dom.dispatchEvent(event);
  return event;
}

function select(view: EditorView, from: number, to = from) {
  view.dispatch(
    view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)),
  );
}

function paragraphs(...lines: string[]) {
  return editorSchema.nodes.doc.create(
    null,
    lines.map((line) =>
      editorSchema.nodes.paragraph.create(
        null,
        line ? editorSchema.text(line) : null,
      ),
    ),
  );
}

describe("F-024 container key actions", () => {
  const node = (
    type: string,
    children: ProseMirrorNode[] = [],
    attrs: Record<string, unknown> | null = null,
  ) => editorSchema.node(type, attrs, children);
  const doc = (...children: ProseMirrorNode[]) => node("doc", children);
  const p = (value = "") =>
    node("paragraph", value ? [editorSchema.text(value)] : []);
  const item = (...children: ProseMirrorNode[]) => node("list_item", children);
  const quote = (...children: ProseMirrorNode[]) =>
    node("blockquote", children);
  const callout = (...children: ProseMirrorNode[]) =>
    node("callout", children, { tone: "blue", icon: "💡" });
  const toggle = (...children: ProseMirrorNode[]) =>
    node("toggle", children, { open: true, summary: "标题" });
  const table = (...cells: ProseMirrorNode[]) =>
    node("table", [node("table_row", cells)]);
  const atoms = [
    node("diagram", [], { engine: "mermaid", source: "flowchart TD; A --> B" }),
    node("file_attachment", [], {
      id: "file",
      name: "file.txt",
      mime: "text/plain",
      size: 4,
    }),
    node("image", [], { src: "assets/image.png", alt: "图片" }),
    node("horizontal_rule"),
    node("math_block", [], { source: "x^2" }),
    node("unknown_block", [], { original_type: "future", raw: "opaque" }),
  ];

  function caret(
    document: ProseMirrorNode,
    block: ProseMirrorNode,
    offset: number,
  ) {
    let position: number | undefined;
    document.descendants((child, pos) => {
      if (child === block) position = pos + 1 + offset;
      return position === undefined;
    });
    if (position === undefined) throw new Error("Missing textblock");
    return EditorState.create({
      doc: document,
      selection: TextSelection.create(document, position),
    });
  }

  function action(key: string, state: EditorState) {
    let next = state;
    expect(
      runKeyAction(key, state, (tr) => {
        next = state.apply(tr);
      }),
    ).toBe(true);
    next.doc.check();
    return next;
  }

  it.each([
    ["blockquote", quote],
    ["callout", callout],
    ["toggle", toggle],
  ] as const)(
    "AC-024-01 exits a trailing empty paragraph in %s after two Enters",
    (_name, wrap) => {
      const content = p("abc");
      const state = action("Enter", caret(doc(wrap(content)), content, 3));
      expect(state.doc.eq(doc(wrap(p("abc"), p())))).toBe(true);
      const exited = action("Enter", state);
      expect(exited.doc.eq(doc(wrap(p("abc")), p()))).toBe(true);
      expect(exited.selection.$from.parent).toBe(exited.doc.lastChild);
    },
  );

  it("AC-024-01 handles sole and middle empty children and exits only one nesting level", () => {
    for (const wrap of [quote, callout, toggle]) {
      const empty = p();
      const sole = action("Enter", caret(doc(wrap(empty)), empty, 0));
      expect(
        sole.doc.eq(wrap === toggle ? doc(toggle(p()), p()) : doc(p())),
      ).toBe(true);
      expect(sole.selection.$from.parent).toBe(sole.doc.lastChild);

      const middle = action(
        "Enter",
        caret(doc(wrap(p("a"), empty, p("b"))), empty, 0),
      );
      const expected =
        wrap === toggle
          ? doc(toggle(p("a"), p(), p(), p("b")))
          : doc(wrap(p("a")), p(), wrap(p("b")));
      expect(middle.doc.eq(expected)).toBe(true);
      const target =
        wrap === toggle ? middle.doc.child(0).child(2) : middle.doc.child(1);
      expect(middle.selection.$from.parent).toBe(target);
    }

    const empty = p();
    const nested = action(
      "Enter",
      caret(
        doc(node("bullet_list", [item(p("项"), quote(p("引用"), empty))])),
        empty,
        0,
      ),
    );
    const parent = nested.doc.child(0).child(0);
    expect(parent.eq(item(p("项"), quote(p("引用")), p()))).toBe(true);
    expect(nested.selection.$from.parent).toBe(parent.lastChild);
  });

  it("AC-024-02 joins non-first children in wrappers, list items and table cells, preserving marks and the caret", () => {
    const wrappers = [
      quote,
      callout,
      toggle,
      (...children: ProseMirrorNode[]) =>
        node("bullet_list", [item(...children)]),
      (...children: ProseMirrorNode[]) =>
        node("task_list", [node("task_item", children, { checked: true })]),
      (...children: ProseMirrorNode[]) => table(node("table_cell", children)),
      (...children: ProseMirrorNode[]) => table(node("table_header", children)),
    ];
    const marked = editorSchema.text("def", [editorSchema.marks.bold.create()]);
    for (const wrap of wrappers) {
      for (const current of [p(), node("paragraph", [marked])]) {
        const result = action(
          "Backspace",
          caret(doc(wrap(p("abc"), current)), current, 0),
        );
        const merged = node("paragraph", [
          editorSchema.text("abc"),
          ...current.content.content,
        ]);
        expect(result.doc.eq(doc(wrap(merged)))).toBe(true);
        expect(result.selection.$from.parent.eq(merged)).toBe(true);
        expect(result.selection.$from.parentOffset).toBe(3);
      }
    }

    const current = p("d");
    const nested = doc(
      quote(
        p("a"),
        node("bullet_list", [item(callout(p("b"), p("c"), atoms[0]))]),
        current,
      ),
    );
    const result = action("Backspace", caret(nested, current, 0));
    const expected = doc(
      quote(
        p("a"),
        node("bullet_list", [item(callout(p("b"), p("cd"), atoms[0]))]),
      ),
    );
    expect(result.doc.eq(expected)).toBe(true);
    expect(result.selection.$from.parentOffset).toBe(1);
  });

  it("AC-024-03 lifts only the first block and protects toggle summaries and cells", () => {
    const first = p("a");
    for (const wrap of [quote, callout]) {
      const lifted = action(
        "Backspace",
        caret(doc(wrap(first, p("b"))), first, 0),
      );
      expect(lifted.doc.eq(doc(p("a"), wrap(p("b"))))).toBe(true);
      expect(lifted.selection.$from.parent).toBe(lifted.doc.firstChild);
      expect(
        action("Backspace", caret(doc(wrap(first)), first, 0)).doc.eq(
          doc(p("a")),
        ),
      ).toBe(true);
    }

    for (const first of [p(), p("a")]) {
      for (const block of [
        toggle(first, p("b")),
        table(node("table_cell", [first, p("b")])),
        table(node("table_header", [first])),
      ]) {
        const state = caret(doc(block), first, 0);
        const result = action("Backspace", state);
        expect(result).toBe(state);
      }
    }

    const nested = doc(node("bullet_list", [item(quote(first, p("b")))]));
    expect(
      action("Backspace", caret(nested, first, 0)).doc.eq(
        doc(node("bullet_list", [item(p("a"), quote(p("b")))])),
      ),
    ).toBe(true);
  });

  it.each(atoms.map((atom) => [atom.type.name, atom] as const))(
    "AC-024-04 selects %s on the first Backspace and deletes it on a second keypress",
    (_type, atom) => {
      for (const current of [p(), p("仍在")]) {
        const state = caret(doc(atom, current), current, 0);
        const result = action("Backspace", state);
        expect(
          result.doc.eq(current.content.size ? state.doc : doc(atom)),
        ).toBe(true);
        expect(result.selection).toBeInstanceOf(NodeSelection);
        expect(result.selection.from).toBe(0);
        expect(result.selection.to).toBe(atom.nodeSize);
        for (const key of ["Backspace", "Delete"])
          expect(action(key, result).doc.eq(doc(current))).toBe(true);
      }

      const empty = p();
      const nested = action(
        "Backspace",
        caret(doc(quote(atom, empty)), empty, 0),
      );
      expect(nested.doc.eq(doc(quote(atom)))).toBe(true);
      expect(nested.selection.from).toBe(1);
      expect(action("Delete", nested).doc.eq(doc(quote(p())))).toBe(true);
    },
  );

  it("AC-024-05 joins the last descendant textblock, and enters the last table cell only from an empty paragraph", () => {
    const code = (value: string) =>
      node("code_block", [editorSchema.text(value)], { language: "text" });
    const wrappers = [
      quote,
      callout,
      toggle,
      (...children: ProseMirrorNode[]) =>
        node("bullet_list", [item(p("先")), item(callout(...children))]),
      (...children: ProseMirrorNode[]) =>
        node("ordered_list", [item(...children)], { order: 3 }),
      (...children: ProseMirrorNode[]) =>
        node("task_list", [node("task_item", children, { checked: true })]),
      (...children: ProseMirrorNode[]) =>
        table(
          node("table_header", [p("表头")]),
          node("table_cell", [p("同格首段"), ...children]),
        ),
      (...children: ProseMirrorNode[]) => code(children[0].textContent),
    ];
    for (const wrap of wrappers) {
      for (const current of [p(), p("d")]) {
        const previous = wrap(p("abc"));
        const state = caret(doc(previous, current), current, 0);
        const result = action("Backspace", state);
        if (previous.type.name === "table" && current.content.size) {
          expect(result).toBe(state);
        } else {
          const merged = `abc${current.textContent}`;
          expect(result.doc.eq(doc(wrap(p(merged))))).toBe(true);
          expect(result.selection.$from.parent.textContent).toBe(merged);
          expect(result.selection.$from.parentOffset).toBe(3);
        }
      }
    }

    const heading = node("heading", [editorSchema.text("标题")], { level: 2 });
    const previous = quote(p("引用"));
    expect(
      action("Backspace", caret(doc(previous, heading), heading, 0)).doc.eq(
        doc(previous, p("标题")),
      ),
    ).toBe(true);
    const softBreak = node("paragraph", [node("hard_break")]);
    const incompatible = caret(doc(code("abc"), softBreak), softBreak, 0);
    expect(action("Backspace", incompatible)).toBe(incompatible);
  });

  it("AC-024-06 promotes empty nested items after the outer item and keeps surrounding siblings", () => {
    const empty = p();
    const numbered = (...children: ProseMirrorNode[]) =>
      node("ordered_list", children, { order: 3 });
    const inner = numbered(item(p("前")), item(empty), item(p("后")));
    const nested = caret(
      doc(numbered(item(p("父"), inner), item(p("外")))),
      empty,
      0,
    );
    const promoted = action("Enter", nested);
    expect(
      promoted.doc.eq(
        doc(
          numbered(
            item(p("父"), numbered(item(p("前")))),
            item(p(), node("ordered_list", [item(p("后"))], { order: 5 })),
            item(p("外")),
          ),
        ),
      ),
    ).toBe(true);
    expect(promoted.selection.$from.parent).toBe(
      promoted.doc.child(0).child(1).firstChild,
    );

    const checked = (...children: ProseMirrorNode[]) =>
      node("task_item", children, { checked: true });
    const tasks = (...children: ProseMirrorNode[]) =>
      node("task_list", children);
    const nestedTasks = tasks(checked(empty));
    const taskResult = action(
      "Enter",
      caret(doc(tasks(checked(p("父"), nestedTasks))), empty, 0),
    );
    expect(
      taskResult.doc.eq(doc(tasks(checked(p("父")), node("task_item", [p()])))),
    ).toBe(true);
    const mixedResult = action(
      "Enter",
      caret(doc(numbered(item(p("父"), toggle(nestedTasks)))), empty, 0),
    );
    expect(
      mixedResult.doc.eq(doc(numbered(item(p("父"), toggle(p())), item(p())))),
    ).toBe(true);

    const topLevel = action(
      "Enter",
      caret(doc(numbered(item(p("前")), item(empty), item(p("后")))), empty, 0),
    );
    expect(
      topLevel.doc.eq(
        doc(
          numbered(item(p("前"))),
          p(),
          node("ordered_list", [item(p("后"))], { order: 5 }),
        ),
      ),
    ).toBe(true);
    expect(topLevel.selection.$from.parent).toBe(topLevel.doc.child(1));
  });

  it("AC-024-07 checks all textblock cursor positions with four keys and reverses each edit in one transaction", () => {
    const sample = doc(
      node("heading", [editorSchema.text("heading")]),
      p("---"),
      p("$$"),
      quote(p("quote"), p(), callout(p("nested"), p()), p("tail")),
      callout(p("callout"), p(), p("tail")),
      toggle(p(), p("toggle"), p()),
      p("after"),
      node("bullet_list", [
        item(
          p("bullet"),
          p("second"),
          node("ordered_list", [item(p("nested")), item(p())]),
        ),
      ]),
      p(),
      node("task_list", [
        node("task_item", [p("task"), p()]),
        node("task_item", [p()]),
      ]),
      p("after"),
      table(
        node("table_header", [p("header")]),
        node("table_cell", [p("cell"), p("second")]),
      ),
      p(),
      node("code_block", [editorSchema.text("  code\n\n")]),
      p(),
      ...atoms.flatMap((atom) => [atom, p()]),
    );
    sample.check();
    sample.descendants((block, pos) => {
      if (!block.isTextblock) return;
      for (const offset of [
        0,
        Math.floor(block.content.size / 2),
        block.content.size,
      ]) {
        for (const key of ["Enter", "Backspace", "Delete", "Shift-Enter"]) {
          const context = `${key} on ${block.type.name} at ${pos}+${offset}`;
          const state = EditorState.create({
            doc: sample,
            selection: TextSelection.create(sample, pos + 1 + offset),
          });
          const transactions: Transaction[] = [];
          expect(
            () => runKeyAction(key, state, (tr) => transactions.push(tr)),
            context,
          ).not.toThrow();
          expect(transactions.length, context).toBeLessThanOrEqual(1);
          for (const tr of transactions) {
            expect(() => state.apply(tr).doc.check(), context).not.toThrow();
            const undo = EditorState.create({ doc: tr.doc }).tr;
            for (let index = tr.steps.length - 1; index >= 0; index -= 1)
              undo.step(tr.steps[index].invert(tr.docs[index]));
            expect(undo.doc.eq(sample), context).toBe(true);
          }
        }
      }
    });
  });

  it("AC-024-07 undoes a container exit and a merge through the mounted editor's Loro history", async () => {
    vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue(
      fixtureRect(30, 20, 10, 20) as DOMRect,
    );
    const snapshot = doc(callout(p("abc"), p()));
    const mounted = mountLyoEditor({
      docId: "container-undo",
      initialSnapshot: snapshot.toJSON(),
    });
    await hydrate();
    const view = mounted.view();
    const position = 2 + p("abc").nodeSize;
    const initial = view.state.doc;
    act(() => {
      select(view, position);
      expect(press(view, "Enter").defaultPrevented).toBe(true);
    });
    expect(view.state.doc.childCount).toBe(2);
    act(() => press(view, "z", { ctrlKey: true }));
    await hydrate();
    expect(view.state.doc.eq(initial)).toBe(true);

    act(() => {
      select(view, position);
      expect(press(view, "Backspace").defaultPrevented).toBe(true);
    });
    expect(view.state.doc.firstChild?.childCount).toBe(1);
    act(() => press(view, "z", { ctrlKey: true }));
    await hydrate();
    expect(view.state.doc.eq(initial)).toBe(true);
  });
});

const disposals: (() => void)[] = [];

function mountView(
  doc = paragraphs(""),
  onMenu = vi.fn<(value: MenuTrigger | undefined) => void>(),
) {
  const host = document.body.appendChild(document.createElement("div"));
  const view = new EditorView(host, {
    state: EditorState.create({
      doc,
      plugins: [
        createSlashMenuPlugin(onMenu),
        createEditorKeymap(),
        createMarkdownInputRulesPlugin(),
      ],
    }),
  });
  disposals.push(() => {
    view.destroy();
    host.remove();
  });
  return view;
}

afterEach(() => {
  for (const dispose of disposals.splice(0).reverse()) dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const testLink = new URL("/", "https:" + "//example.com").origin;

describe("F-045 KaTeX math rendering", () => {
  beforeEach(() => clearMathRenderCache());

  it("AC-045-01 renders block math offline and reuses a source cache", async () => {
    const source = String.raw`\int_0^1 x^2 dx = \frac{1}{3}`;
    const makeView = () => {
      const host = document.body.appendChild(document.createElement("div"));
      const doc = editorSchema.node("doc", null, [
        editorSchema.nodes.math_block.create({ source }),
      ]);
      const view = {
        dom: host,
        editable: true,
        state: { doc },
      } as unknown as EditorView;
      const block = doc.firstChild;
      if (!block) throw new Error("math block missing");
      const nodeView = mathBlockView(block, view, () => 0);
      host.append(nodeView.dom);
      disposals.push(() => {
        nodeView.destroy?.();
        host.remove();
      });
    };
    makeView();
    makeView();
    await vi.waitFor(() => {
      expect(
        document.querySelectorAll(".lyo-math-rendered .katex").length,
      ).toBe(2);
    });
    expect(mathRenderStats()).toMatchObject({ calls: 1 });
    expect(mathRenderStats().cacheHits).toBeGreaterThanOrEqual(1);
  });

  it("AC-045-01 renders inline math while retaining the source child", async () => {
    const source = "E = mc^2";
    const mark = editorSchema.marks.math_inline.create({ source });
    const doc = editorSchema.node("doc", null, [
      editorSchema.nodes.paragraph.create(null, [
        editorSchema.text(source, [mark]),
        editorSchema.text(" tail"),
      ]),
    ]);
    const host = document.body.appendChild(document.createElement("div"));
    const view = new EditorView(host, {
      state: EditorState.create({
        doc,
        plugins: [createMathInlinePlugin()],
      }),
    });
    view.dispatch(
      view.state.tr.setSelection(TextSelection.create(view.state.doc, 10)),
    );
    disposals.push(() => {
      view.destroy();
      host.remove();
    });
    await vi.waitFor(() => {
      expect(host.querySelector(".lyo-math-inline .katex")).not.toBeNull();
    });
    expect(host.querySelector("[data-type=math-inline]")?.textContent).toBe(
      source,
    );
  });

  it("AC-045-01 preserves inline widget identity across unrelated edits", async () => {
    const source = "x^2";
    const mark = editorSchema.marks.math_inline.create({ source });
    const doc = editorSchema.node("doc", null, [
      editorSchema.nodes.paragraph.create(null, [
        editorSchema.text(source, [mark]),
        editorSchema.text(" tail"),
      ]),
    ]);
    const host = document.body.appendChild(document.createElement("div"));
    const plugin = createMathInlinePlugin();
    const view = new EditorView(host, {
      state: EditorState.create({ doc, plugins: [plugin] }),
    });
    disposals.push(() => {
      view.destroy();
      host.remove();
    });
    view.dispatch(
      view.state.tr.setSelection(TextSelection.create(view.state.doc, 8)),
    );
    const first = plugin.getState(view.state);
    const firstWidget = first?.decorations
      .find()
      .find((decoration) =>
        String(decoration.spec.key).startsWith("lyo-math-inline:"),
      );
    const calls = mathRenderStats().calls;
    view.dispatch(
      view.state.tr.insertText("!", view.state.doc.content.size - 1),
    );
    const second = plugin.getState(view.state);
    const secondWidget = second?.decorations
      .find()
      .find((decoration) =>
        String(decoration.spec.key).startsWith("lyo-math-inline:"),
      );
    expect(
      secondWidget?.spec.key,
      JSON.stringify(
        second?.decorations.find().map((decoration) => decoration.spec.key),
      ),
    ).toBe(firstWidget?.spec.key);
    expect(secondWidget?.type.eq(firstWidget?.type)).toBe(true);
    expect(mathRenderStats().calls).toBe(calls);
  });

  it("AC-045-02 toggles inline source visibility when the selection enters and leaves", () => {
    const source = "x^2";
    const mark = editorSchema.marks.math_inline.create({ source });
    const doc = editorSchema.node("doc", null, [
      editorSchema.nodes.paragraph.create(null, [
        editorSchema.text(source, [mark]),
        editorSchema.text(" tail"),
      ]),
    ]);
    const host = document.body.appendChild(document.createElement("div"));
    const view = new EditorView(host, {
      state: EditorState.create({ doc, plugins: [createMathInlinePlugin()] }),
    });
    disposals.push(() => {
      view.destroy();
      host.remove();
    });
    expect(host.querySelector(".lyo-math-inline")).not.toBeNull();
    view.dispatch(
      view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)),
    );
    expect(host.querySelector(".lyo-math-inline")).toBeNull();
    view.dispatch(
      view.state.tr.setSelection(TextSelection.create(view.state.doc, 5)),
    );
    expect(host.querySelector(".lyo-math-inline")).not.toBeNull();
  });

  it("AC-045-02 renders the edited inline source after the caret leaves the formula", async () => {
    const original = "E = mc^2";
    const mark = editorSchema.marks.math_inline.create({ source: original });
    const doc = editorSchema.node("doc", null, [
      editorSchema.nodes.paragraph.create(null, [
        editorSchema.text(original, [mark]),
        editorSchema.text(" tail"),
      ]),
    ]);
    const host = document.body.appendChild(document.createElement("div"));
    const view = new EditorView(host, {
      state: EditorState.create({
        doc,
        plugins: [createMathInlinePlugin()],
      }),
    });
    disposals.push(() => {
      view.destroy();
      host.remove();
    });

    view.dispatch(
      view.state.tr.setSelection(TextSelection.create(view.state.doc, 6)),
    );
    view.dispatch(view.state.tr.insertText(" + 1"));
    const edited = "E = m + 1c^2";
    expect(view.state.doc.textContent).toContain(edited);
    view.dispatch(
      view.state.tr.setSelection(
        TextSelection.create(view.state.doc, view.state.doc.content.size - 1),
      ),
    );

    await vi.waitFor(() => {
      expect(
        host.querySelector<HTMLElement>(".lyo-math-inline")?.dataset.source,
      ).toBe(edited);
    });
  });

  it("AC-045-02 exposes block source editing through keyboard focus and Escape", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const source = "x^2";
    const doc = editorSchema.node("doc", null, [
      editorSchema.nodes.math_block.create({ source }),
    ]);
    const view = {
      dom: host,
      editable: true,
      state: { doc },
    } as unknown as EditorView;
    const node = doc.firstChild;
    if (!node) throw new Error("math block missing");
    const nodeView = mathBlockView(node, view, () => 0);
    host.append(nodeView.dom);
    expect(view.state.doc.nodeAt(0)?.type).toBe(node.type);
    const preview = host.querySelector<HTMLElement>(".lyo-math-block__preview");
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea");
    if (!preview || !textarea) throw new Error("math block controls missing");
    preview.focus();
    preview.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(document.activeElement).toBe(textarea);
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(document.activeElement).toBe(preview);
    nodeView.destroy?.();
    host.remove();
  });

  it("AC-045-02 defers block source dispatch while composing and syncs at compositionend", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const source = "x^2";
    const doc = editorSchema.node("doc", null, [
      editorSchema.nodes.math_block.create({ source }),
    ]);
    let dispatches = 0;
    const editorState = EditorState.create({ doc });
    const view = {
      dom: host,
      editable: true,
      state: editorState,
      dispatch(transaction: Parameters<typeof editorState.apply>[0]) {
        dispatches += 1;
        this.state = this.state.apply(transaction);
      },
    } as unknown as EditorView;
    const node = doc.firstChild;
    if (!node) throw new Error("math block missing");
    const nodeView = mathBlockView(node, view, () => 0);
    host.append(nodeView.dom);
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea");
    if (!textarea) throw new Error("math source missing");
    textarea.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true }),
    );
    textarea.value = "x^3";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    expect(dispatches).toBe(0);
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true }),
    );
    expect(dispatches).toBe(1);
    expect(view.state.doc.firstChild?.attrs.source as string).toBe("x^3");
    nodeView.destroy?.();
    host.remove();
  });

  it("AC-045-01 bounds the render cache and retries failed formula renders", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const views: NodeView[] = [];
    for (let index = 0; index < 257; index += 1) {
      const block = editorSchema.nodes.math_block.create({
        source: `x_${index}`,
      });
      const view = {
        dom: host,
        editable: true,
        state: { doc: editorSchema.node("doc", null, [block]) },
      } as unknown as EditorView;
      const nodeView = mathBlockView(block, view, () => 0);
      views.push(nodeView);
      host.append(nodeView.dom);
    }
    await vi.waitFor(() => {
      expect(host.querySelectorAll(".lyo-math-rendered").length).toBe(257);
    });
    expect(mathRenderStats().entries).toBeLessThanOrEqual(256);
    views.forEach((nodeView) => {
      nodeView.destroy?.();
    });
    host.replaceChildren();
    const invalid = String.raw`\frac{`;
    const firstBlock = editorSchema.nodes.math_block.create({
      source: invalid,
    });
    const firstView = {
      dom: host,
      editable: true,
      state: { doc: editorSchema.node("doc", null, [firstBlock]) },
    } as unknown as EditorView;
    const firstNodeView = mathBlockView(firstBlock, firstView, () => 0);
    host.append(firstNodeView.dom);
    await vi.waitFor(() =>
      expect(host.querySelector(".lyo-math-error")).not.toBeNull(),
    );
    const callsAfterFirstFailure = mathRenderStats().calls;
    const secondBlock = editorSchema.nodes.math_block.create({
      source: invalid,
    });
    const secondView = {
      dom: host,
      editable: true,
      state: { doc: editorSchema.node("doc", null, [secondBlock]) },
    } as unknown as EditorView;
    const secondNodeView = mathBlockView(secondBlock, secondView, () => 0);
    host.append(secondNodeView.dom);
    await vi.waitFor(() =>
      expect(host.querySelectorAll(".lyo-math-error").length).toBe(2),
    );
    expect(mathRenderStats().calls).toBeGreaterThan(callsAfterFirstFailure);
    firstNodeView.destroy?.();
    secondNodeView.destroy?.();
    host.remove();
  });

  it("AC-045-02 keeps invalid source editable and reports a readable error", async () => {
    const source = String.raw`\frac{`;
    const host = document.body.appendChild(document.createElement("div"));
    const doc = editorSchema.node("doc", null, [
      editorSchema.nodes.math_block.create({ source }),
    ]);
    const view = {
      dom: host,
      editable: true,
      state: { doc },
    } as unknown as EditorView;
    const block = doc.firstChild;
    if (!block) throw new Error("math block missing");
    const nodeView = mathBlockView(block, view, () => 0);
    host.append(nodeView.dom);
    await vi.waitFor(() => {
      expect(host.querySelector(".lyo-math-error")?.textContent).toContain(
        "公式语法错误",
      );
    });
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe(
      source,
    );
    nodeView.destroy?.();
    host.remove();
  });

  it("AC-045-03 preserves inline and block source through rendered clipboard HTML", () => {
    const source = "x^2";
    const inline = editorSchema.marks.math_inline.create({ source });
    const doc = editorSchema.node("doc", null, [
      editorSchema.nodes.math_block.create({ source }),
      editorSchema.nodes.paragraph.create(null, [
        editorSchema.text(source, [inline]),
      ]),
    ]);
    const html = document.createElement("div");
    html.append(
      DOMSerializer.fromSchema(editorSchema).serializeFragment(doc.content),
    );
    const parsed = DOMParser.fromSchema(editorSchema).parse(html);
    expect(parsed.child(0).attrs.source).toBe(source);
    expect(parsed.child(1).firstChild?.marks[0]?.attrs.source).toBe(source);
    expect(html.querySelector("[data-type=math-inline]")?.textContent).toBe(
      source,
    );
  });

  it("AC-045-03 prefers the inline text over a stale source attribute", async () => {
    const stale = "E = mc^2";
    const current = "E = mc^3";
    const mark = editorSchema.marks.math_inline.create({ source: stale });
    const doc = editorSchema.node("doc", null, [
      editorSchema.nodes.paragraph.create(null, [
        editorSchema.text(current, [mark]),
        editorSchema.text(" tail"),
      ]),
    ]);
    const host = document.body.appendChild(document.createElement("div"));
    const view = new EditorView(host, {
      state: EditorState.create({
        doc,
        plugins: [createMathInlinePlugin()],
      }),
    });
    disposals.push(() => {
      view.destroy();
      host.remove();
    });
    view.dispatch(
      view.state.tr.setSelection(
        TextSelection.create(view.state.doc, view.state.doc.content.size - 1),
      ),
    );
    await vi.waitFor(() => {
      expect(
        host.querySelector<HTMLElement>(".lyo-math-inline")?.dataset.source,
      ).toBe(current);
    });

    const html = document.createElement("div");
    html.append(
      DOMSerializer.fromSchema(editorSchema).serializeFragment(doc.content),
    );
    expect(html.querySelector("[data-type=math-inline]")?.textContent).toBe(
      current,
    );
    const parsed = DOMParser.fromSchema(editorSchema).parse(html);
    expect(parsed.child(0).firstChild?.marks[0]?.attrs.source).toBe(current);
  });

  it("AC-045-04 keeps KaTeX lazy and documents the offline decision", () => {
    const source = readFileSync(
      resolve("packages/editor/src/mathView.ts"),
      "utf8",
    );
    const adr = readFileSync(
      resolve("docs/adr/0015-katex-offline-math.md"),
      "utf8",
    );
    expect(source).toContain('import("katex")');
    expect(source).toContain('import("katex/dist/katex.min.css" as string)');
    expect(source).not.toMatch(/from ["']katex["']/);
    expect(adr).toContain("katex@0.19.1");
    expect(adr).toContain("trust: false");
  });
});

describe("F-007 live EditorView regressions", () => {
  it.each([
    ["# 啊塞啊塞d", "heading", "啊塞啊塞d", { level: 1 }],
    ["## 啊大赛啊", "heading", "啊大赛啊", { level: 2 }],
    ["- 123123", "bullet_list", "123123"],
    ["– 123123", "bullet_list", "123123"],
    ["— 123123", "bullet_list", "123123"],
    ["* 123123", "bullet_list", "123123"],
    ["1. 第一", "ordered_list", "第一", { order: 1 }],
    ["[] 待办", "task_list", "待办"],
    ["[ ] 待办", "task_list", "待办"],
    ["[x] 待办", "task_list", "待办"],
    ["[X] 待办", "task_list", "待办"],
    ["- [ ] 待办", "task_list", "待办"],
    ["- [x] 待办", "task_list", "待办"],
    ["– [x] 待办", "task_list", "待办"],
    ["> 引用", "blockquote", "引用"],
  ])(
    "converts %s inside a document with surrounding paragraphs",
    (input, type, label, attrs) => {
      const view = mountView(paragraphs("而非", "行尾", "下一段"));
      select(view, view.state.doc.child(0).nodeSize + 1);
      typeText(view, input);
      expect(view.state.doc.child(0).textContent).toBe("而非");
      const converted = view.state.doc.child(1);
      expect(converted.type.name).toBe(type);
      expect(converted.textContent).toBe(`${label}行尾`);
      if (attrs) expect(converted.attrs).toMatchObject(attrs);
      if (type === "task_list")
        expect(converted.firstChild?.attrs.checked).toBe(
          /\[[xX]\]/.test(input),
        );
      expect(view.state.doc.child(2).textContent).toBe("下一段");
      expect(view.state.selection.$from.parentOffset).toBe(label.length);
      view.state.doc.check();
    },
  );

  it.each([
    ["**较长粗体字样**", "较长粗体字样", "bold"],
    ["*较长的斜体字样*", "较长的斜体字样", "italic"],
    ["`一条命令代码`", "一条命令代码", "code"],
    ["~~较长文本应删除~~", "较长文本应删除", "strike"],
    [`[链接](${testLink})`, "链接", "link"],
    ["$x^22$", "x^22", "math_inline"],
  ])(
    "replaces %s and preserves unmarked text on each side",
    (input, label, mark) => {
      const view = mountView(paragraphs("而非", "前面的普通文字后缀"));
      const prefix = "前面的普通文字";
      select(view, view.state.doc.child(0).nodeSize + 1 + prefix.length);
      typeText(view, input);
      expect(view.state.storedMarks).toEqual([]);
      typeText(view, "继续");
      const paragraph = view.state.doc.child(1);
      expect(paragraph.textContent).toBe(`${prefix}${label}继续后缀`);
      expect(paragraph.child(0).marks).toEqual([]);
      expect(paragraph.child(1).marks.map((item) => item.type.name)).toEqual([
        mark,
      ]);
      expect(paragraph.child(2).marks).toEqual([]);
      if (mark === "link")
        expect(view.dom.querySelector("a")?.getAttribute("href")).toBe(
          testLink,
        );
      if (mark === "math_inline")
        expect(
          view.dom.querySelector("span[data-type=math-inline]")?.textContent,
        ).toBe(label);
    },
  );

  it.each([
    ["---", "horizontal_rule", "paragraph"],
    ["```rust ", "code_block", "code_block"],
    ["```mermaid ", "diagram", "paragraph"],
    ["$$ ", "math_block", "paragraph"],
  ])(
    "converts %s with the caret in an editable block",
    (prefix, type, caret) => {
      const view = mountView(paragraphs("保留"));
      typeText(view, prefix);
      expect(view.state.doc.firstChild?.type.name).toBe(type);
      expect(view.state.selection.$from.parent.type.name).toBe(caret);
      expect(view.state.selection.$from.parent.textContent).toBe("保留");
      expect(view.state.selection.$from.parentOffset).toBe(0);
    },
  );

  it.each([
    ["---", "horizontal_rule", "paragraph"],
    ["```plantuml", "diagram", "paragraph"],
    ["```rust", "code_block", "code_block"],
    ["$$", "math_block", "paragraph"],
  ])("transforms the complete %s marker on Enter", (marker, type, caret) => {
    const view = mountView(paragraphs(marker));
    select(view, marker.length + 1);
    expect(press(view, "Enter").defaultPrevented).toBe(true);
    expect(view.state.doc.firstChild?.type.name).toBe(type);
    expect(view.state.selection.$from.parent.type.name).toBe(caret);
    expect(view.state.selection.$from.parentOffset).toBe(0);
  });

  it("joins at a paragraph boundary, selects a preceding atom and deletes selected text", () => {
    const view = mountView(paragraphs("上一段", "", "下一段"));
    select(view, view.state.doc.child(0).nodeSize + 1);
    expect(press(view, "Backspace").defaultPrevented).toBe(true);
    expect(view.state.doc.childCount).toBe(2);
    expect(view.state.selection.$from.parentOffset).toBe(3);
    select(view, view.state.doc.child(0).nodeSize + 1);
    expect(press(view, "Backspace").defaultPrevented).toBe(true);
    expect(view.state.doc.textContent).toBe("上一段下一段");
    const rule = editorSchema.nodes.horizontal_rule.create();
    view.dispatch(view.state.tr.insert(0, rule));
    select(view, rule.nodeSize + 1);
    expect(press(view, "Backspace").defaultPrevented).toBe(true);
    expect(view.state.doc.firstChild?.eq(rule)).toBe(true);
    expect(view.state.selection).toBeInstanceOf(NodeSelection);
    expect(press(view, "Delete").defaultPrevented).toBe(true);
    expect(view.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(press(view, "Backspace").defaultPrevented).toBe(false);
    select(view, 1, view.state.doc.content.size - 1);
    expect(runKeyAction("Backspace", view.state)).toBe(true);
    expect(press(view, "Backspace").defaultPrevented).toBe(true);
    expect(view.state.doc.textContent).toBe("");
  });

  it("splits only the selected heading and bypasses IME and modified key presses", () => {
    const view = mountView(parseMarkdown("# 第一\n## 正在编辑\n### 最后一节"));
    select(view, view.state.doc.child(0).nodeSize + 3);
    expect(press(view, "Enter", { isComposing: true }).defaultPrevented).toBe(
      false,
    );
    expect(press(view, "Backspace", { keyCode: 229 }).defaultPrevented).toBe(
      false,
    );
    expect(press(view, "Enter", { metaKey: true }).defaultPrevented).toBe(
      false,
    );
    expect(press(view, "Enter").defaultPrevented).toBe(true);
    expect(
      view.state.doc.content.content.map((node) => [
        node.type.name,
        node.textContent,
      ]),
    ).toEqual([
      ["heading", "第一"],
      ["heading", "正在"],
      ["paragraph", "编辑"],
      ["heading", "最后一节"],
    ]);
    expect(view.state.selection.$from.parentOffset).toBe(0);
    expect(view.state.selection.$from.parent.textContent).toBe("编辑");
  });

  it("lifts a middle item without losing adjacent or nested content", () => {
    const view = mountView(parseMarkdown("1. 第一\n2. 第二\n3. 第三"));
    const first = view.state.doc.firstChild?.firstChild;
    if (!first) throw new Error("Missing list item");
    select(view, first.nodeSize + 3);
    expect(view.state.doc.firstChild?.childCount).toBe(3);
    expect(press(view, "Backspace").defaultPrevented).toBe(true);
    expect(
      view.state.doc.content.content.map((node) => [
        node.type.name,
        node.textContent,
      ]),
    ).toEqual([
      ["ordered_list", "第一"],
      ["paragraph", "第二"],
      ["ordered_list", "第三"],
    ]);
    expect(view.state.doc.lastChild?.attrs.order).toBe(3);
    expect(view.state.selection.$from.parent.textContent).toBe("第二");
    expect(view.state.selection.$from.parentOffset).toBe(0);
  });

  it("checks the committed block after composition ends", async () => {
    const view = mountView(paragraphs("而非", ""));
    select(view, view.state.doc.child(0).nodeSize + 1);
    view.dom.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true }),
    );
    typeText(view, "# 中文");
    expect(view.state.doc.child(1).type.name).toBe("paragraph");
    view.dom.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true }),
    );
    await vi.waitFor(() =>
      expect(view.state.doc.child(1).type.name).toBe("heading"),
    );
    expect(view.state.doc.child(1).textContent).toBe("中文");
    expect(view.state.selection.$from.parentOffset).toBe(2);
  });

  it("tracks slash ranges, dismisses on selection and Escape, and preserves surrounding text", () => {
    const onMenu = vi.fn<(value: MenuTrigger | undefined) => void>();
    const view = mountView(paragraphs("https:/"), onMenu);
    select(view, view.state.doc.content.size - 1);
    typeText(view, "/example.com");
    expect(onMenu).not.toHaveBeenCalled();
    press(view, "Enter");
    typeText(view, "/bg");
    expect(onMenu).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "slash", query: "bg" }),
    );
    const { from } = view.state.selection;
    view.dispatch(view.state.tr.delete(from - 3, from));
    expect(onMenu).toHaveBeenLastCalledWith(undefined);
    typeText(view, "/bg");
    expect(press(view, "Escape").defaultPrevented).toBe(true);
    expect(onMenu).toHaveBeenLastCalledWith(undefined);
    view.dispatch(
      view.state.tr.delete(
        view.state.selection.from - 3,
        view.state.selection.from,
      ),
    );
    typeText(view, "/bg");
    select(view, 1, 2);
    expect(onMenu).toHaveBeenLastCalledWith(undefined);
    select(view, view.state.doc.content.size - 1);
    expect(
      executeSlashCommand(view.state, (tr) => view.dispatch(tr), "table"),
    ).toBe(true);
    expect(view.state.doc.lastChild?.type.name).toBe("table");
    expect(view.state.selection.$from.parent.type.name).toBe("paragraph");
    expect(view.state.selection.$from.depth).toBe(4);

    const inline = mountView(paragraphs("前缀 后缀"));
    select(inline, 4);
    typeText(inline, "/bt");
    expect(
      executeSlashCommand(inline.state, (tr) => inline.dispatch(tr), "heading"),
    ).toBe(true);
    expect(inline.state.doc.firstChild?.textContent).toBe("前缀 后缀");
    expect(inline.state.selection.$from.parent.type.name).toBe("heading");
  });
});

function mountLyoEditor(props: LyoEditorProps) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const updates = vi.spyOn(EditorView.prototype, "updateState");
  disposals.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  const render = (props: LyoEditorProps) =>
    act(() => root.render(createElement(LyoEditor, props)));
  render(props);
  return {
    host,
    render,
    view() {
      const view = updates.mock.contexts.find((candidate) =>
        host.contains(candidate.dom),
      );
      if (!view) throw new Error("EditorView was not mounted");
      return view;
    },
  };
}

async function hydrate() {
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
}

describe("F-038 list spacing", () => {
  const { doc, paragraph, list_item, task_item } = editorSchema.nodes;
  const p = (text: string) => paragraph.create(null, editorSchema.text(text));
  const list = (
    kind: "bullet_list" | "ordered_list" | "task_list",
    first: string,
    ...blocks: ProseMirrorNode[]
  ) => {
    const item = kind === "task_list" ? task_item : list_item;
    return editorSchema.nodes[kind].create(null, [
      item.create(null, [p(first), ...blocks]),
      item.create(null, p(`${first} sibling`)),
    ]);
  };
  const gap = "var(--lyo-space-2)";
  const paragraphGap = "var(--lyo-paragraph-gap)";

  beforeEach(() => {
    const style = document.createElement("style");
    style.textContent = readFileSync(
      resolve("packages/editor/src/editor.css"),
      "utf8",
    );
    document.head.appendChild(style);
    disposals.push(() => style.remove());
  });

  const render = async (...blocks: ProseMirrorNode[]) => {
    const mounted = mountLyoEditor({
      docId: "f038-spacing",
      initialSnapshot: doc.create(null, blocks).toJSON(),
    });
    await hydrate();
    return mounted.view().dom;
  };

  const styleOf = (editor: HTMLElement, selector: string) => {
    const element = editor.querySelector(selector);
    if (!element) throw new Error(`Missing list element ${selector}`);
    return getComputedStyle(element);
  };

  it.each(["bullet_list", "ordered_list", "task_list"] as const)(
    "AC-038-01 assigns one gap to three levels and adjacent %s blocks",
    async (kind) => {
      const editor = await render(
        list(kind, "A", list(kind, "A1", list(kind, "A1a"))),
        list(kind, "B"),
      );
      expect(styleOf(editor, ":scope > :is(ul, ol)").marginBlockEnd).toBe(gap);
      const nested = editor.querySelectorAll("li :is(ul, ol)");
      expect(nested).toHaveLength(2);
      for (const childList of nested) {
        const style = getComputedStyle(childList);
        expect(style.display).toBe("flow-root");
        expect(style.marginBlock).toBe("0");
        expect(style.marginBlockStart).toBe(gap);
      }
      const siblings = editor.querySelectorAll("li + li");
      expect(siblings).toHaveLength(4);
      for (const sibling of siblings)
        expect(getComputedStyle(sibling).marginBlockStart).toBe(gap);
      for (const row of editor.querySelectorAll("li p"))
        expect(getComputedStyle(row).marginBlockEnd).toBe("0");
    },
  );

  it.each([
    ["task_list", "bullet_list"],
    ["bullet_list", "task_list"],
    ["task_list", "task_list"],
    ["bullet_list", "ordered_list"],
    ["ordered_list", "bullet_list"],
  ] as const)(
    "AC-038-02 applies the same spacing from %s into %s",
    async (outer, inner) => {
      const editor = await render(list(outer, "Parent", list(inner, "Child")));
      const nested = styleOf(editor, "li :is(ul, ol)");
      expect(nested.display).toBe("flow-root");
      expect(nested.marginBlock).toBe("0");
      expect(nested.marginBlockStart).toBe(gap);
      expect(styleOf(editor, "li p").marginBlockEnd).toBe("0");
      expect(styleOf(editor, "li + li").marginBlockStart).toBe(gap);
    },
  );

  it.each(["bullet_list", "ordered_list", "task_list"] as const)(
    "AC-038-03 uses the paragraph gap on both sides of %s",
    async (kind) => {
      const editor = await render(
        p("Before"),
        list(kind, "Parent", list(kind, "Child")),
        p("After"),
      );
      expect(styleOf(editor, ":scope > p:first-child").marginBlockEnd).toBe(
        paragraphGap,
      );
      expect(styleOf(editor, ":scope > :is(ul, ol)").marginBlockEnd).toBe(
        paragraphGap,
      );
      expect(styleOf(editor, "li:last-child p").marginBlockEnd).toBe("0");
    },
  );
});

// AC-038-04 has WebKit geometry evidence in spec 038 §6.
// AC-038-05 runs through just verify and check-specs.
// AC-037-03 has browser geometry evidence in spec 037 §5.
// AC-037-04 runs through just verify and check-specs.
describe("F-037 gutter vertical alignment", () => {
  const controlHeight = 28;
  const glyph = (top: number) => ({
    top,
    bottom: top + 15,
    left: 100,
    right: 100,
  });

  it("AC-037-01 centers selection and hover icons on the text in shell coordinates", () => {
    const view = mountView(paragraphs("正文"));
    const shell = view.dom.parentElement as HTMLElement;
    shell.classList.add("lyo-editor__shell");
    vi.spyOn(shell, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 20, 600, 400),
    );
    const line = glyph(75);
    const coords = vi.spyOn(view, "coordsAtPos").mockReturnValue(line);
    const block = view.dom.firstElementChild as Element;
    for (const hit of [
      blockHandlePosition(view, 1),
      hoveredBlockHandlePosition(view, 0, block),
    ]) {
      expect(hit?.height).toBe(15);
      expect((hit?.top ?? Number.NaN) + 20 + controlHeight / 2).toBeCloseTo(
        (line.top + line.bottom) / 2,
      );
    }
    expect(coords.mock.calls).toEqual([[1], [1]]);
  });

  it("AC-037-01 uses the hovered paragraph inside a container and keeps the action target", () => {
    const view = mountView(
      editorSchema.nodes.doc.create(
        null,
        editorSchema.nodes.blockquote.create(
          null,
          paragraphs("第一段", "第二段").content,
        ),
      ),
    );
    const block = view.dom.firstElementChild as Element;
    const second = 2 + view.state.doc.child(0).child(0).nodeSize;
    vi.spyOn(view, "posAtCoords").mockReturnValue({
      pos: second + 1,
      inside: second - 1,
    });
    const coords = vi.spyOn(view, "coordsAtPos").mockReturnValue(glyph(86));
    const hit = hoveredBlockHandlePosition(view, 0, block, {
      left: 102,
      top: 94,
    });
    expect(coords).toHaveBeenCalledWith(second);
    expect(hit.pos).toBe(0);
    expect(hit.top + controlHeight / 2).toBeCloseTo(93.5);
  });

  it("AC-037-02 top-aligns a divider and a code NodeView", async () => {
    const mounted = mountLyoEditor({
      docId: "f037-blocks",
      initialSnapshot: parseMarkdown("---\n\n```\n甲\n乙\n```").toJSON(),
    });
    await hydrate();
    const view = mounted.view();
    const coords = vi.spyOn(view, "coordsAtPos");
    expect(
      view.state.doc.content.content.map((node) => node.type.name),
    ).toEqual(["horizontal_rule", "code_block"]);
    view.state.doc.forEach((node, pos) => {
      const block = view.nodeDOM(pos) as Element;
      const height = node.type.name === "code_block" ? 90 : 1;
      vi.spyOn(block, "getBoundingClientRect").mockReturnValue(
        new DOMRect(100, 40, 420, height),
      );
      expect(hoveredBlockHandlePosition(view, pos, block)).toMatchObject({
        pos,
        top: 40,
        height,
      });
    });
    expect(coords).not.toHaveBeenCalled();
  });

  it("AC-037-02 uses the first line of a multiline paragraph and each list item", () => {
    const { doc: docType, bullet_list, list_item } = editorSchema.nodes;
    const prose = paragraphs("第一行 第二行", "第一项 续行", "第二项");
    const view = mountView(
      docType.create(null, [
        prose.child(0),
        bullet_list.create(null, [
          list_item.create(null, prose.child(1)),
          list_item.create(null, prose.child(2)),
        ]),
      ]),
    );
    const { doc } = view.state;
    const first = doc.child(0).nodeSize + 1;
    const second = first + doc.child(1).child(0).nodeSize;
    const coords = vi.spyOn(view, "coordsAtPos").mockImplementation((pos) => {
      if (pos === 1) return glyph(35);
      if (pos === first + 2) return glyph(92);
      if (pos === second + 2) return glyph(160);
      throw new Error(`Unexpected line position: ${pos}`);
    });
    for (const pos of [0, first + 1, second + 1]) {
      const paragraph = view.nodeDOM(pos) as Element;
      vi.spyOn(paragraph, "getBoundingClientRect").mockReturnValue(
        new DOMRect(100, 20, 400, 78),
      );
    }
    const block = view.dom.firstElementChild as Element;
    expect(hoveredBlockHandlePosition(view, 0, block).top).toBe(28.5);
    expect(listItemHandlePosition(view, first)?.top).toBe(85.5);
    expect(listItemHandlePosition(view, second)?.top).toBe(153.5);
    expect(coords.mock.calls).toEqual([[1], [first + 2], [second + 2]]);
  });
});

describe("F-034 gutter motion and nested lists", () => {
  const {
    doc,
    paragraph,
    list_item,
    bullet_list,
    ordered_list,
    task_item,
    task_list,
  } = editorSchema.nodes;
  const p = (text: string) => paragraph.create(null, editorSchema.text(text));
  const li = (text: string, ...children: ProseMirrorNode[]) =>
    list_item.create(null, [p(text), ...children]);
  const css = () =>
    readFileSync(resolve("packages/editor/src/editor.css"), "utf8");
  const positionOf = (tree: ProseMirrorNode, text: string) => {
    let position: number | undefined;
    tree.descendants((node, pos) => {
      if (node.type.name === "list_item" || node.type.name === "task_item") {
        if (node.firstChild?.textContent === text) position = pos;
      }
    });
    if (position === undefined) throw new Error(`Missing item ${text}`);
    return position;
  };
  const pointer = (target: Element, x: number, y: number) =>
    act(() => {
      target.dispatchEvent(
        new MouseEvent("pointermove", {
          bubbles: true,
          clientX: x,
          clientY: y,
        }),
      );
    });
  const gutterOf = (host: HTMLElement) => {
    const gutter = host.querySelector<HTMLElement>(".lyo-gutter");
    if (!gutter) throw new Error("Gutter missing");
    return gutter;
  };
  const nextFrame = () =>
    act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));

  it("AC-034-01 AC-034-05 keeps one gutter mounted, positions before enabling token transitions and skips long jumps", async () => {
    // Equal heights isolate motion from the F-037 alignment offset.
    vi.spyOn(EditorView.prototype, "coordsAtPos").mockImplementation(
      (pos) => new DOMRect(100, pos === 1 ? 10 : 280, 0, 28),
    );
    const mounted = mountLyoEditor({
      docId: "f034-motion",
      initialSnapshot: paragraphs("甲", "乙").toJSON(),
    });
    await hydrate();
    const view = mounted.view();
    const gutter = gutterOf(mounted.host);
    act(() => select(view, 1));
    vi.spyOn(
      view.dom.parentElement as HTMLElement,
      "getBoundingClientRect",
    ).mockReturnValue(new DOMRect(100, 0, 600, 310));
    vi.spyOn(
      gutter.parentElement as HTMLElement,
      "getBoundingClientRect",
    ).mockReturnValue(new DOMRect(100, 0, 600, 310));
    expect(gutter.style.transform).toMatch(/^translate3d\(/);
    expect(gutter.style.insetBlockStart).toBe("");
    await nextFrame();
    expect(gutter.dataset.ready).toBe("true");
    act(() => select(view, 4));
    expect(gutter.dataset.jump).toBe("true");
    expect(gutter.style.transform).toBe("translate3d(-56px, 280px, 0)");
    await nextFrame();
    expect(gutter.dataset.jump).toBeUndefined();

    act(() => {
      const tr = view.state.tr.insertText("/", 4, 5);
      view.dispatch(tr.setSelection(TextSelection.create(tr.doc, 5)));
    });
    expect(gutter.dataset.visible).toBe("false");
    expect(gutter.getAttribute("aria-hidden")).toBe("true");
    expect(gutter.querySelector("button")?.tabIndex).toBe(-1);
    expect(gutterOf(mounted.host)).toBe(gutter);
    expect(css()).toMatch(
      /transform var\(--lyo-duration-base\) var\(--lyo-ease-out\),\s*opacity var\(--lyo-duration-fast\) var\(--lyo-ease-standard\)/,
    );
    expect(css()).toMatch(
      /\.lyo-gutter\s*\{[^}]*opacity: 0;\s*pointer-events: none;/,
    );
    expect(css()).toMatch(
      /\.lyo-gutter\[data-visible="true"\]\s*\{[^}]*opacity: 1;/,
    );
    expect(css()).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.lyo-gutter\[data-ready="true"\][^{}]*\{\s*transition: none/,
    );
  });

  it("AC-034-02 re-hits on captured scroll and resize, then returns to the selection after the leave delay", async () => {
    let scroll = 0;
    let clippedTop = 0;
    const mounted = mountLyoEditor({
      docId: "f034-scroll",
      initialSnapshot: paragraphs("甲", "乙", "丙").toJSON(),
    });
    await hydrate();
    const view = mounted.view();
    const host = view.dom.parentElement as HTMLElement;
    const shell = host.parentElement as HTMLElement;
    mounted.host.style.overflow = "auto";
    vi.spyOn(mounted.host, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, clippedTop, 700, 200),
    );
    for (const element of [host, shell])
      vi.spyOn(element, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(100, -scroll, 600, 210),
      );
    [...view.dom.children].forEach((block, index) => {
      vi.spyOn(block, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(100, index * 45 - scroll, 600, 36),
      );
    });
    vi.spyOn(view, "coordsAtPos").mockImplementation(
      (pos) => new DOMRect(100, Math.floor((pos - 1) / 3) * 45 - scroll, 0, 28),
    );
    act(() => select(view, 1));
    const gutter = gutterOf(mounted.host);
    pointer(view.dom, 108, 25);
    expect(gutter.style.transform).toBe("translate3d(-56px, 0px, 0)");
    scroll = 45;
    mounted.host.dispatchEvent(new Event("scroll"));
    await nextFrame();
    expect(gutter.style.transform).toBe("translate3d(-56px, 45px, 0)");
    expect(gutter.dataset.follow).toBe("true");
    expect(gutter.dataset.visible).toBe("true");
    scroll = 90;
    window.dispatchEvent(new Event("resize"));
    await nextFrame();
    expect(gutter.style.transform).toBe("translate3d(-56px, 90px, 0)");
    clippedTop = 30;
    window.dispatchEvent(new Event("resize"));
    await nextFrame();
    expect(gutter.style.transform).toBe("translate3d(-56px, 90px, 0)");
    await act(
      () =>
        new Promise<void>((done) => setTimeout(done, blockHandleLeaveDelay)),
    );
    expect(gutter.style.transform).toBe("translate3d(-56px, 0px, 0)");
  });

  it("AC-034-03 resolves the innermost list hit and positions from its first line", () => {
    const tree = doc.create(null, [
      p("正文"),
      bullet_list.create(null, [
        li("父", bullet_list.create(null, [li("子"), li("第二项")])),
      ]),
    ]);
    const view = mountView(tree);
    const parent = positionOf(tree, "父");
    const child = positionOf(tree, "子");
    const second = positionOf(tree, "第二项");
    const topList = tree.child(0).nodeSize;
    const nestedList = child - 1;
    const editor = view.dom.parentElement as HTMLElement;
    editor.className = "lyo-editor";
    editor.parentElement?.classList.add("lyo-editor__shell");
    disposals.push(() =>
      editor.parentElement?.classList.remove("lyo-editor__shell"),
    );
    vi.spyOn(
      editor.parentElement as HTMLElement,
      "getBoundingClientRect",
    ).mockReturnValue(new DOMRect(100, 10, 500, 200));
    for (const [pos, left, top, height] of [
      [0, 100, 10, 25],
      [topList, 100, 40, 120],
      [parent, 120, 40, 120],
      [nestedList, 120, 74, 75],
      [child, 141, 74, 30],
      [child + 1, 141, 76, 28],
      [second, 141, 108, 30],
    ]) {
      vi.spyOn(
        view.nodeDOM(pos) as Element,
        "getBoundingClientRect",
      ).mockReturnValue(new DOMRect(left, top, 400, height));
    }
    const hit = (y: number) =>
      blockHandleTargetAtY(view, [0, topList], new DOMRect(), y);
    vi.spyOn(view, "coordsAtPos").mockReturnValue(new DOMRect(141, 76, 0, 28));
    expect(hit(14)).toEqual({ topIndex: 0, itemPos: undefined });
    expect(hit(50)).toEqual({ topIndex: 1, itemPos: parent });
    expect(hit(80)).toEqual({ topIndex: 1, itemPos: child });
    expect(hit(122)).toEqual({ topIndex: 1, itemPos: second });
    expect(listItemHandlePosition(view, child)).toMatchObject({
      pos: child,
      left: -36,
      top: 66,
    });
    const nodeDOM = view.nodeDOM.bind(view);
    vi.spyOn(view, "nodeDOM").mockImplementation((pos) =>
      pos === nestedList ? null : nodeDOM(pos),
    );
    expect(hit(122)).toEqual({ topIndex: 1, itemPos: parent });
  });

  it("AC-034-03 edits only the targeted sibling list and preserves content and numbering on conversion", () => {
    const deep = bullet_list.create(null, [li("孙")]);
    const ordered = ordered_list.create({ order: 7 }, [
      li("甲", deep),
      li("乙"),
      li("丙"),
    ]);
    const tree = doc.create(null, [
      p("前"),
      bullet_list.create(null, [li("父", ordered), li("另一个父项")]),
      p("后"),
    ]);
    const state = EditorState.create({ doc: tree });
    const [first, middle, last] = ["甲", "乙", "丙"].map((name) =>
      positionOf(tree, name),
    );
    const contents = (tr: Transaction | null) => {
      if (!tr) throw new Error("List transaction missing");
      tr.doc.check();
      return tr.doc.child(1).child(0);
    };
    const texts = (node: ProseMirrorNode) =>
      node.content.content.map((child) => child.textContent);
    expect(moveBlockTransactionAtPos(state, first, -1)).toBeNull();
    expect(moveBlockTransactionAtPos(state, last, 1)).toBeNull();
    expect(
      texts(contents(moveBlockTransactionAtPos(state, middle, -1)).child(1)),
    ).toEqual(["乙", "甲孙", "丙"]);
    expect(
      texts(contents(moveBlockTransactionAtPos(state, middle, 1)).child(1)),
    ).toEqual(["甲孙", "丙", "乙"]);
    expect(
      texts(contents(duplicateBlockTransactionAtPos(state, first)).child(1)),
    ).toEqual(["甲孙", "甲孙", "乙", "丙"]);
    expect(
      texts(contents(deleteBlockTransactionAtPos(state, first)).child(1)),
    ).toEqual(["乙", "丙"]);
    expect(
      contents(deleteBlockTransactionAtPos(state, positionOf(tree, "孙")))
        .child(1)
        .child(0).childCount,
    ).toBe(1);
    const converted = contents(
      convertBlockTransactionAtPos(state, middle, "heading", { level: 2 }),
    );
    expect(texts(converted)).toEqual(["父", "甲孙", "乙", "丙"]);
    expect(converted.child(1).attrs.order).toBe(7);
    expect(converted.child(2).type.name).toBe("heading");
    expect(converted.child(2).attrs.level).toBe(2);
    expect(converted.child(3).attrs.order).toBe(9);
    const lifted = contents(
      convertBlockTransactionAtPos(state, positionOf(tree, "孙"), "paragraph"),
    );
    expect(lifted.child(1).child(0).child(1).type.name).toBe("paragraph");
    const changedList = contents(
      convertBlockTransactionAtPos(state, middle, "task_list"),
    );
    expect(changedList.child(2).firstChild?.type.name).toBe("task_item");
    expect(copyBlockLinkAtPos(state, middle, "笔记/1")).toBe(
      "lyo://%E7%AC%94%E8%AE%B0%2F1#block-1-item-0-1",
    );
    for (const [background, name] of [
      [false, "text_color"],
      [true, "bg_color"],
    ] as const) {
      const list = contents(
        setBlockSemanticColorTransactionAtPos(state, first, "blue", background),
      ).child(1);
      const item = list.child(0);
      expect(item.child(0).firstChild?.marks[0]).toMatchObject({
        type: { name },
        attrs: { color: "blue" },
      });
      expect(
        item.child(1).child(0).child(0).firstChild?.marks[0].type.name,
      ).toBe(name);
      expect(list.child(1).firstChild?.firstChild?.marks).toEqual([]);
    }
    expect(
      texts(contents(insertBlockTransactionAtPos(state, middle)).child(1)),
    ).toEqual(["甲孙", "乙", "", "丙"]);
    expect(
      texts(
        contents(insertBlockTransactionAtPos(state, middle, true)).child(1),
      ),
    ).toEqual(["甲孙", "", "乙", "丙"]);
  });

  it.each([false, true])(
    "AC-034-03 routes right-click and Alt=%s insertion through a nested task item",
    async (altKey) => {
      const showContextMenu = vi
        .fn<NonNullable<LyoEditorProps["showContextMenu"]>>()
        .mockResolvedValue("delete-block");
      const tree = doc.create(null, [
        bullet_list.create(null, [
          li(
            "父",
            task_list.create(null, [
              task_item.create({ checked: true }, p("甲")),
              task_item.create(null, p("乙")),
            ]),
          ),
        ]),
      ]);
      const mounted = mountLyoEditor({
        docId: `f034-task-${altKey}`,
        initialSnapshot: tree.toJSON(),
        showContextMenu,
      });
      await hydrate();
      const view = mounted.view();
      const itemPos = positionOf(view.state.doc, "甲");
      act(() => select(view, itemPos + 2));
      const gutter = gutterOf(mounted.host);
      act(() =>
        gutter
          .querySelector('button[aria-label="块操作"]')
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true })),
      );
      const up =
        mounted.host.querySelector<HTMLButtonElement>(
          '[role="menuitem"][aria-label="上移"]',
        ) ??
        Array.from(
          mounted.host.querySelectorAll<HTMLButtonElement>(
            ".lyo-editor__block-row",
          ),
        ).find((button) => button.textContent?.trim() === "上移");
      expect(up?.disabled).toBe(true);
      act(() =>
        gutter
          .querySelector('button[aria-label="插入块"]')
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true, altKey })),
      );
      const list = () => view.state.doc.child(0).child(0).child(1);
      expect(list().child(altKey ? 0 : 1).textContent).toBe("/");
      expect(list().child(altKey ? 1 : 0).attrs.checked).toBe(true);
      expect(mounted.host.querySelector(".lyo-slash")).not.toBeNull();
      expect(gutter.dataset.visible).toBe("false");
      await act(async () => {
        const item = view.nodeDOM(positionOf(view.state.doc, "甲")) as Element;
        item.querySelector("p")?.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 30,
            clientY: 30,
          }),
        );
      });
      expect(showContextMenu).toHaveBeenCalled();
      expect(list().textContent).toBe("/乙");
    },
  );

  it("AC-034-04 uses a list-indent token, depth markers and a task-safe hairline", () => {
    const styles = css();
    const token = JSON.parse(
      readFileSync(resolve("packages/design-tokens/tokens.json"), "utf8"),
    );
    expect(token.ui.size["list-indent"]).toBe("20px");
    expect(styles).toContain(
      "padding-inline-start: var(--lyo-size-list-indent)",
    );
    for (const type of [
      "disc",
      "circle",
      "square",
      "decimal",
      "lower-alpha",
      "lower-roman",
    ])
      expect(styles).toContain(`list-style: ${type};`);
    expect(styles).toMatch(
      /:is\(ul:not\(\[data-type="task-list"\]\), ol\)\s*\{\s*margin-block: 0;\s*border-inline-start: [^;]*var\(--lyo-border-hairline\)/,
    );
    expect(styles).toMatch(
      /ul\[data-type="task-list"\]\s*\{\s*list-style: none;\s*padding-inline-start: 0;/,
    );
  });
});

function codeCaretHarness(options: {
  coords: (side: number) => DOMRect;
  preRect: DOMRect;
  wrap?: boolean;
  range?: { top: number; bottom: number };
}) {
  const shell = document.createElement("div");
  const editor = document.createElement("div");
  const code = document.createElement("div");
  const pre = document.createElement("pre");
  const text = document.createTextNode("code");
  pre.style.lineHeight = "20px";
  if (options.wrap) pre.dataset.wrap = "true";
  pre.append(text);
  code.append(pre);
  editor.style.overflow = "auto";
  editor.append(code);
  const caret = document.createElement("span");
  shell.append(editor, caret);
  document.body.append(shell);
  Object.defineProperty(window.Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  for (const element of [editor, shell])
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 500, 200),
    );
  vi.spyOn(pre, "getBoundingClientRect").mockReturnValue(options.preRect);
  if (options.range)
    vi.spyOn(pre.ownerDocument, "getSelection").mockReturnValue({
      isCollapsed: true,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: pre.firstChild,
        getBoundingClientRect: () => options.range,
      }),
    } as never);
  const view = {
    isDestroyed: false,
    dom: editor,
    state: {
      selection: {
        head: 1,
        $head: {
          before: () => 0,
          parentOffset: 1,
          parent: { textBetween: () => "x" },
        },
      },
    },
    nodeDOM: () => code,
    domAtPos: () => ({ node: text, offset: 0 }),
    coordsAtPos: (_pos: number, side: number) => options.coords(side),
  };
  const stop = watchCodeCaretPosition(view as never, caret, 1);
  return { caret, shell, stop };
}

describe("F-031 code caret and block handle hover", () => {
  it("AC-043-01 keeps floating listeners stable when only a position refresh runs", () => {
    const shell = document.createElement("div");
    const boundary = document.createElement("div");
    const floating = document.createElement("div");
    shell.append(boundary, floating);
    document.body.append(shell);
    const add = vi.spyOn(window, "addEventListener");
    const stop = watchFloating(
      floating,
      boundary,
      () => new DOMRect(20, 20, 10, 10),
      "bottom-start",
      ["top-start"],
    );
    const registrations = add.mock.calls.filter(
      ([type]) => type === "scroll" || type === "resize",
    );
    stop.refresh();
    stop.refresh();
    expect(
      add.mock.calls.filter(([type]) => type === "scroll" || type === "resize"),
    ).toHaveLength(registrations.length);
    expect(registrations.map(([type]) => type)).toEqual(["scroll", "resize"]);
    stop();
    shell.remove();
  });

  it("AC-043-03 hides the code caret once it scrolls outside the pre viewport", () => {
    // The pre scrolls horizontally on its own, so its own box is a clip that
    // the ancestor walk in visibleBoundary cannot see.
    const { caret, shell, stop } = codeCaretHarness({
      coords: () => new DOMRect(400, 10, 1, 20),
      preRect: new DOMRect(100, 0, 50, 200),
    });
    expect(caret.style.visibility).toBe("hidden");
    stop();
    shell.remove();
  });

  it("AC-043-03 keeps the code caret on the row the collapsed range occupies at a soft wrap", () => {
    // The preferred side sits on the previous visual row; the collapsed DOM
    // range decides the row the next character lands on.
    const { caret, shell, stop } = codeCaretHarness({
      coords: (side) =>
        side === 1 ? new DOMRect(10, 100, 1, 20) : new DOMRect(10, 10, 1, 20),
      preRect: new DOMRect(0, 0, 500, 400),
      wrap: true,
      range: { top: 105, bottom: 118 },
    });
    expect(caret.style.visibility).toBe("visible");
    expect(caret.style.top).toBe("100px");
    stop();
    shell.remove();
  });

  it("AC-043-01 retains the block offset cache across composition and menu state changes", async () => {
    const mounted = mountLyoEditor({
      docId: "ac043-block-cache",
      initialSnapshot: editorSchema.nodes.doc
        .create(null, [
          editorSchema.nodes.paragraph.create(null, editorSchema.text("甲")),
        ])
        .toJSON(),
    });
    await hydrate();
    const view = mounted.view();
    const editor = view.dom.parentElement as HTMLElement;
    const shell = editor.parentElement as HTMLElement;
    vi.spyOn(mounted.host, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 700, 200),
    );
    vi.spyOn(editor, "getBoundingClientRect").mockReturnValue(
      new DOMRect(100, 0, 600, 200),
    );
    vi.spyOn(shell, "getBoundingClientRect").mockReturnValue(
      new DOMRect(100, 0, 600, 200),
    );
    [...view.dom.children].forEach((block) => {
      vi.spyOn(block, "getBoundingClientRect").mockReturnValue(
        new DOMRect(100, 0, 600, 28),
      );
    });
    const forEach = vi.spyOn(view.state.doc, "forEach");
    const before = forEach.mock.calls.length;
    const hover = () =>
      act(() =>
        view.dom.dispatchEvent(
          new MouseEvent("pointermove", {
            bubbles: true,
            clientX: 108,
            clientY: 10,
          }),
        ),
      );
    hover();
    act(() =>
      view.dom.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true }),
      ),
    );
    act(() =>
      view.dom.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true }),
      ),
    );
    await hydrate();
    hover();
    expect(forEach.mock.calls.length).toBe(before);
  });

  it("AC-031-01 AC-031-04 AC-032-01 finds collapsed carets on all code lines", () => {
    const { code_block: code, paragraph, doc } = editorSchema.nodes;
    const block = doc.create(null, [
      code.create(null, editorSchema.text("\nx\n\ny\n")),
      code.create(),
      paragraph.create(),
    ]);
    for (const pos of [1, 2, 3, 4, 5, 6, 7, 9])
      expect(
        codeCaretEligible(TextSelection.create(block, pos), true, false),
      ).toBe(true);
    expect(
      codeCaretEligible(TextSelection.create(block, 11), true, false),
    ).toBe(false);
    expect(codeCaretEligible(NodeSelection.create(block, 0), true, false)).toBe(
      false,
    );
    expect(
      codeCaretEligible(TextSelection.create(block, 1, 2), true, false),
    ).toBe(false);
    expect(
      codeCaretEligible(TextSelection.create(block, 1), false, false),
    ).toBe(false);
    expect(codeCaretEligible(TextSelection.create(block, 1), true, true)).toBe(
      false,
    );
  });

  it("AC-032-01 prefers the following glyph at hard line starts and the preceding glyph elsewhere", () => {
    const { code_block: code, doc } = editorSchema.nodes;
    const block = doc.create(null, [
      code.create(null, editorSchema.text("ab\n\ncd\n")),
      code.create(),
    ]);
    expect(
      Array.from({ length: 8 }, (_, offset) =>
        codeCaretSide(block.resolve(1 + offset)),
      ),
    ).toEqual([1, -1, -1, 1, 1, -1, -1, 1]);
    expect(codeCaretSide(block.resolve(10))).toBe(1);
  });

  // AC-032-02 and AC-032-04 use system WKWebView evidence in spec 032 §6.
  // AC-032-05 runs through just verify and check-specs.
  it("AC-031-02 AC-031-04 AC-032-03 decorates the code block without inserting caret DOM into its content", async () => {
    const { code_block: code, doc } = editorSchema.nodes;
    const initialSnapshot = doc
      .create(null, [code.create(null, editorSchema.text("x\n"))])
      .toJSON();
    const props = { docId: "f031-caret", initialSnapshot };
    const mounted = mountLyoEditor(props);
    await hydrate();
    const view = mounted.view();
    const block = view.dom.querySelector(".lyo-code");
    const content = block?.querySelector("code");
    const overlay = () => mounted.host.querySelector(".lyo-editor__code-caret");
    const decorated = () => block?.hasAttribute("data-caret-overlay");
    const visible = () => {
      expect(decorated()).toBe(true);
      expect(overlay()?.parentElement).toBe(
        mounted.host.querySelector(".lyo-editor__shell"),
      );
    };
    const hidden = () => {
      expect(decorated()).toBe(false);
      expect(overlay()).toBeNull();
    };
    act(() => {
      select(view, 3);
      view.focus();
    });
    visible();
    act(() => select(view, 1, 3));
    hidden();
    act(() => select(view, 3));
    const contentBefore = Array.from(content?.childNodes ?? []);
    act(() =>
      view.dom.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true }),
      ),
    );
    hidden();
    expect(block?.querySelector("code")).toBe(content);
    expect(Array.from(content?.childNodes ?? [])).toEqual(contentBefore);
    act(() =>
      view.dom.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true }),
      ),
    );
    await hydrate();
    visible();
    act(() => view.dom.blur());
    hidden();
    act(() => view.focus());
    visible();
    mounted.render({ ...props, readOnly: true });
    hidden();
  });

  it("AC-031-03 AC-031-04 partitions gaps at midpoints and clamps to outer blocks", () => {
    const rects = [
      { top: 10, bottom: 30 },
      { top: 50, bottom: 100 },
      { top: 100, bottom: 140 },
    ];
    const blockAt = (y: number) =>
      blockIndexAtY(rects.length, (index) => rects[index], y);
    expect([0, 20, 39, 40, 75, 99, 100, 160].map(blockAt)).toEqual([
      0, 0, 0, 1, 1, 1, 2, 2,
    ]);
    expect(blockIndexAtY(0, (index) => rects[index], 10)).toBeNull();
  });
});

// AC-031-05 runs through just verify and check-specs. Browser evidence is recorded in spec 031 §6.

describe("F-007 mounted LyoEditor", () => {
  it.each(["no snapshot", "empty snapshot", "existing snapshot"] as const)(
    "AC-040-01 keeps every local edit undoable with %s",
    async (scenario) => {
      let time = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => time);
      const source = createLoroSession().doc;
      const existing = scenario === "existing snapshot";
      const onLocalUpdate = vi.fn<(read: () => Uint8Array) => void>();
      if (existing) {
        const seed = mountLyoEditor({ docId: "seed", onLocalUpdate });
        await hydrate();
        act(() => typeText(seed.view(), "基"));
        const update = onLocalUpdate.mock.lastCall?.[0]?.();
        if (!update) throw new Error("Missing seed update");
        source.import(update);
        onLocalUpdate.mockClear();
      }
      const initialSnapshot =
        scenario === "no snapshot"
          ? undefined
          : source.export({ mode: "snapshot" });
      const props = { docId: "history", initialSnapshot, onLocalUpdate };
      const editor = mountLyoEditor(props);
      await hydrate();
      const view = editor.view();
      const baseline = view.state.doc;
      expect(baseline.textContent).toBe(existing ? "基" : "");
      expect(onLocalUpdate).not.toHaveBeenCalled();

      for (const letter of ["A", "B", "C"]) {
        time += 2500;
        act(() => {
          select(view, view.state.doc.content.size - 1);
          typeText(view, letter);
        });
      }
      const text = () => view.state.doc.textContent;
      expect(text()).toBe(`${baseline.textContent}ABC`);
      for (const remaining of ["AB", "A", "", ""]) {
        act(() => press(view, "z", { metaKey: true }));
        expect(text()).toBe(baseline.textContent + remaining);
      }
      expect(view.state.doc.eq(baseline)).toBe(true);
      view.state.doc.check();
      act(() => press(view, "z", { metaKey: true, shiftKey: true }));
      expect(text()).toBe(`${baseline.textContent}A`);

      if (existing) {
        const remote = mountLyoEditor({ ...props, docId: "remote" });
        await hydrate();
        onLocalUpdate.mockClear();
        act(() => typeText(remote.view(), "远"));
        const remoteUpdate = onLocalUpdate.mock.lastCall?.[0]?.();
        if (!remoteUpdate) throw new Error("Missing remote update");
        onLocalUpdate.mockClear();
        await act(async () => editor.render({ ...props, remoteUpdate }));
        expect(onLocalUpdate).not.toHaveBeenCalled();
        expect(text()).toContain("远");
        act(() => press(view, "z", { metaKey: true }));
        expect(text()).toBe("基远");
        act(() => press(view, "z", { metaKey: true }));
        expect(text()).toBe("基远");
      }
    },
  );

  // AC-040-04 runs through just verify and check-specs. Evidence is recorded in spec 040 §6.

  it("keeps the same session across callback changes and reopens a structured Loro document without saving on open or import", async () => {
    const empty = createLoroSession().doc.export({ mode: "snapshot" });
    const onLocalUpdate = vi.fn<(read: () => Uint8Array) => void>();
    const onOutlineChange = vi.fn();
    const original = mountLyoEditor({
      docId: "page",
      initialSnapshot: empty,
      onLocalUpdate,
      onOutlineChange,
    });
    await hydrate();
    const view = original.view();
    expect(onLocalUpdate).not.toHaveBeenCalled();
    act(() => {
      typeText(view, "而非");
      press(view, "Enter");
      typeText(view, "## 啊大赛啊");
      press(view, "Enter");
      typeText(view, "– 123123");
    });
    expect(onLocalUpdate).toHaveBeenCalled();
    expect(onOutlineChange).toHaveBeenLastCalledWith([
      expect.objectContaining({ level: 2, text: "啊大赛啊" }),
    ]);
    const replica = createLoroSession().doc;
    const bytes = onLocalUpdate.mock.lastCall?.[0]?.();
    if (!bytes) throw new Error("Missing local Loro update");
    replica.import(bytes);
    const snapshot = replica.export({ mode: "snapshot" });
    const onSaveAfterOpen = vi.fn();
    const reopened = mountLyoEditor({
      docId: "page",
      initialSnapshot: snapshot,
      onLocalUpdate: onSaveAfterOpen,
    });
    await hydrate();
    const reopenedView = reopened.view();
    expect(reopenedView.state.doc.toJSON()).toEqual(view.state.doc.toJSON());
    expect(reopened.host.querySelector("h2")?.textContent).toBe("啊大赛啊");
    expect(reopened.host.querySelector("ul li")?.textContent).toBe("123123");
    expect(onSaveAfterOpen).not.toHaveBeenCalled();

    act(() => typeText(view, "远端"));
    const remoteUpdate = onLocalUpdate.mock.lastCall?.[0]?.();
    const newSave = vi.fn();
    await act(async () => {
      reopened.render({
        docId: "page",
        initialSnapshot: snapshot,
        remoteUpdate,
        onLocalUpdate: newSave,
      });
    });
    expect(reopened.view()).toBe(reopenedView);
    expect(reopenedView.state.doc.lastChild?.textContent).toBe("123123远端");
    expect(newSave).not.toHaveBeenCalled();
    act(() => {
      const last = reopenedView.state.doc.content.size - 3;
      select(reopenedView, last);
      typeText(reopenedView, "本地");
    });
    expect(newSave).toHaveBeenCalledTimes(2);
    expect(onSaveAfterOpen).not.toHaveBeenCalled();
  });

  it("searches real mentions, replaces the trigger on Enter/click and toggles task checkboxes", async () => {
    const rect = new DOMRect();
    Object.defineProperties(Range.prototype, {
      getClientRects: { configurable: true, value: () => [] },
      getBoundingClientRect: { configurable: true, value: () => rect },
    });
    const onQueryPages = vi.fn(async () => [
      { pageId: "page-42", label: "目标页" },
    ]);
    const mounted = mountLyoEditor({ docId: "p2", onQueryPages });
    const { host } = mounted;
    await hydrate();
    const view = mounted.view();
    expect(host.querySelector(".lyo-editor__page-query")).toBeNull();

    await act(async () => typeText(view, "前缀 @目标"));
    expect(onQueryPages).toHaveBeenLastCalledWith("目标", undefined);
    expect(host.querySelector('[role="menuitem"]')?.textContent).toBe("目标页");
    act(() => expect(press(view, "Enter").defaultPrevented).toBe(true));
    const mention = host.querySelector('a[data-type="page-mention"]');
    expect(mention?.getAttribute("data-page-id")).toBe("page-42");
    expect(mention?.textContent).toBe("目标页");
    expect(view.state.doc.textContent).toBe("前缀 目标页");

    await act(async () => typeText(view, " [[目标"));
    const result = host.querySelector<HTMLButtonElement>('[role="menuitem"]');
    expect(result).not.toBeNull();
    act(() => result?.click());
    expect(host.querySelectorAll('a[data-type="page-mention"]')).toHaveLength(
      2,
    );

    act(() => {
      press(view, "Enter");
      typeText(view, "[] 一项");
    });
    const checkbox = host.querySelector<HTMLInputElement>(
      'li[data-type="task-item"] input[type="checkbox"]',
    );
    expect(checkbox?.checked).toBe(false);
    act(() => checkbox?.click());
    expect(checkbox?.checked).toBe(true);
    expect(view.state.doc.lastChild?.firstChild?.attrs.checked).toBe(true);
  });
});

describe("F-017 editor floating UX", () => {
  it("AC-017-01 and AC-017-09 mount the pill and slash chrome without layout children", async () => {
    const mounted = mountLyoEditor({ docId: "f017-pill" });
    await hydrate();
    const view = mounted.view();
    act(() => typeText(view, "hello"));
    act(() => select(view, 1, 6));
    await hydrate();
    const pill = mounted.host.querySelector<HTMLElement>(
      '[role="toolbar"][aria-label="文本格式"]',
    );
    expect(pill).not.toBeNull();
    expect(pill?.querySelectorAll("button").length).toBeGreaterThan(5);
    const link = pill?.querySelector<HTMLButtonElement>(
      'button[aria-label="链接"]',
    );
    expect(link).not.toBeNull();
    act(() => link?.click());
    expect(pill?.querySelector('input[aria-label="链接地址"]')).not.toBeNull();
    act(() => {
      const input = pill?.querySelector<HTMLInputElement>(
        'input[aria-label="链接地址"]',
      );
      if (!input) return;
      input.value = "lyo://page";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(view.state.doc.textContent).toBe("hello");

    act(() => {
      view.dispatch(view.state.tr.insertText("/", 1, 6));
    });
    await hydrate();
    const shell = mounted.host.querySelector(".lyo-editor__shell");
    expect(shell?.querySelector(".lyo-slash")).not.toBeNull();
    expect(shell?.querySelector("h2, ul, li")).toBeNull();
  });

  it("AC-017-01 positions selection pills with safe fallback geometry", () => {
    const view = {
      coordsAtPos: () => ({ top: 20, left: 30, right: 50, bottom: 40 }),
    } as unknown as import("../packages/editor/node_modules/prosemirror-view").EditorView;
    expect(safeCoords(view, 1)).toMatchObject({ top: 20, left: 30, width: 20 });
    expect(
      placeAbove(
        { top: 20, left: 30, right: 50, bottom: 40, width: 20, height: 20 },
        { width: 40, height: 20 },
        { width: 200, height: 200 },
        { width: 200, height: 200 },
      ),
    ).toEqual({ top: 48, left: 20 });
    expect(clamp(400, 0, 200)).toBe(200);
  });

  it("AC-017-02 exposes a live table toolbar and applies a blue cell background", async () => {
    const tableSnapshot = {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "table_row",
              content: [
                { type: "table_header", content: [{ type: "paragraph" }] },
                { type: "table_header", content: [{ type: "paragraph" }] },
              ],
            },
            {
              type: "table_row",
              content: [
                { type: "table_cell", content: [{ type: "paragraph" }] },
                { type: "table_cell", content: [{ type: "paragraph" }] },
              ],
            },
          ],
        },
      ],
    };
    const mounted = mountLyoEditor({
      docId: "f017-table",
      initialSnapshot: tableSnapshot,
    });
    await hydrate();
    const view = mounted.view();
    const paragraph = mounted.host.querySelector("td p");
    if (!paragraph) throw new Error("table cell paragraph missing");
    act(() => select(view, view.posAtDOM(paragraph, 0)));
    await hydrate();

    const toolbar = mounted.host.querySelector<HTMLElement>(
      '[role="toolbar"][aria-label="表格操作"]',
    );
    expect(toolbar).not.toBeNull();
    expect(
      toolbar?.querySelector('button[aria-label="单元格背景色"]'),
    ).not.toBeNull();
    expect(toolbar?.textContent).not.toMatch(
      /\b(default|gray|red|orange|yellow|green|blue|purple)\b/,
    );
    expect(
      toolbar
        ?.querySelector('button[aria-label="切换标题行"]')
        ?.getAttribute("aria-pressed"),
    ).toBe("false");

    act(() =>
      toolbar
        ?.querySelector<HTMLButtonElement>('button[aria-label="单元格背景色"]')
        ?.click(),
    );
    const blue = mounted.host.querySelector<HTMLButtonElement>(
      '[role="dialog"][aria-label="单元格背景色"] .lyo-color-swatch[data-color="blue"]',
    );
    expect(blue).not.toBeNull();
    act(() => blue?.click());
    expect(
      view.state.doc.firstChild?.child(1).firstChild?.attrs.background,
    ).toBe("blue");
  });

  it("AC-017-03 mounts the block gutter on the editor shell", async () => {
    vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue({
      top: 20,
      left: 0,
      right: 10,
      bottom: 40,
    } as DOMRect);
    const mounted = mountLyoEditor({ docId: "f017-gutter" });
    await hydrate();
    const paragraph = mounted.host.querySelector(".ProseMirror > p");
    act(() =>
      paragraph?.dispatchEvent(
        new MouseEvent("pointermove", { bubbles: true }),
      ),
    );
    expect(
      mounted.host.querySelector(".lyo-editor__shell .lyo-gutter"),
    ).not.toBeNull();
    expect(mounted.host.querySelector('[aria-label="插入块"]')).not.toBeNull();
    expect(mounted.host.querySelector('[aria-label="块操作"]')).not.toBeNull();
  });

  it("AC-017-04 navigates slash and mention menus and preserves the legacy plugin contract", async () => {
    expect(visibleSlashMenu("").every((item) => !item.hidden)).toBe(true);
    expect(filterSlashMenu("bt")[0]?.label).toBe("标题");

    const slash = mountLyoEditor({ docId: "f017-slash" });
    await hydrate();
    const slashView = slash.view();
    act(() => typeText(slashView, "/"));
    await hydrate();
    const firstActive = slashView.dom.getAttribute("aria-activedescendant");
    expect(firstActive).toBeTruthy();
    act(() => press(slashView, "ArrowDown"));
    await hydrate();
    const secondActive = slashView.dom.getAttribute("aria-activedescendant");
    expect(secondActive).toBeTruthy();
    expect(secondActive).not.toBe(firstActive);
    act(() => press(slashView, "Enter"));
    expect(slashView.state.doc.firstChild?.type.name).toBe("heading");

    const legacy = mountView(paragraphs(""));
    typeText(legacy, "/");
    expect(press(legacy, "ArrowDown").defaultPrevented).toBe(false);

    const mention = mountLyoEditor({
      docId: "f017-mention",
      onQueryPages: () => [
        { pageId: "page-1", label: "第一页" },
        { pageId: "page-2", label: "第二页" },
      ],
    });
    await hydrate();
    const mentionView = mention.view();
    act(() => typeText(mentionView, "@"));
    await hydrate();
    expect(mention.host.querySelectorAll('[role="menuitem"]')).toHaveLength(2);
    act(() => press(mentionView, "ArrowDown"));
    act(() => press(mentionView, "Enter"));
    expect(mentionView.state.doc.textContent).toContain("第二页");
  });

  it("AC-017-05 keeps grouped slash commands ordered and hides unknown blocks", () => {
    const headings = visibleSlashMenu("bt").filter(
      (item) => item.type === "heading",
    );
    expect(headings.map((item) => item.level)).toEqual([1, 2, 3]);
    expect(
      visibleSlashMenu("").some((item) => item.type === "unknown_block"),
    ).toBe(false);
  });

  it("AC-017-06 inserts toggles open by default", () => {
    let state = EditorState.create({
      schema: editorSchema,
      doc: paragraphs(""),
    });
    expect(
      executeSlashCommand(
        state,
        (transaction) => {
          state = state.apply(transaction);
        },
        "toggle",
      ),
    ).toBe(true);
    expect(state.doc.firstChild?.type.name).toBe("toggle");
    expect(state.doc.firstChild?.attrs.open).toBe(true);
  });

  it("AC-017-07 keeps block chrome and semantic styles token-backed", async () => {
    const mounted = mountLyoEditor({ docId: "f017-tokens" });
    await hydrate();
    expect(mounted.host.querySelector(".lyo-editor")).not.toBeNull();
    expect(mounted.host.querySelector(".ProseMirror")).not.toBeNull();
    const css = readFileSync(
      resolve(process.cwd(), "packages/editor/src/editor.css"),
      "utf8",
    );
    expect(css).toContain('[data-text-color="blue"]');
    expect(css).toContain('[data-bg-color="blue"]');
    expect(css).toContain('[data-background="blue"]');
    expect(css).toContain("--lyo-tint-blue");
    expect(css).toContain("appearance: none");
    expect(css).toContain("grid-template-columns: 16px");
    expect(css).toContain(".lyo-code pre");
    expect(css).toContain("var(--lyo-type-11)");
    expect(css).toContain("blockquote");
  });

  it("AC-017-08 applies block transactions for move, color, and conversion", () => {
    const state = EditorState.create({
      schema: editorSchema,
      doc: parseMarkdown("第一\n\n第二"),
    });
    const moved = moveBlockTransaction(state, 0, 1);
    expect(moved).not.toBeNull();
    if (!moved) throw new Error("move transaction missing");
    expect(state.apply(moved).doc.firstChild?.textContent).toBe("第二");
    const colored = setBlockSemanticColorTransaction(state, 0, "blue");
    expect(colored).not.toBeNull();
    if (!colored) throw new Error("color transaction missing");
    expect(
      state.apply(colored).doc.firstChild?.firstChild?.marks[0].attrs.color,
    ).toBe("blue");
    const converted = convertBlockTransaction(state, 0, "heading", {
      level: 2,
    });
    expect(converted).not.toBeNull();
    if (!converted) throw new Error("convert transaction missing");
    expect(state.apply(converted).doc.firstChild?.attrs.level).toBe(2);
  });

  it("AC-023-06 applies final-index moves and treats edge moves as no-ops", () => {
    const state = EditorState.create({ doc: paragraphs("甲", "乙", "丙") });
    const order = (value: EditorState) =>
      value.doc.textBetween(0, value.doc.content.size, "/");
    expect(order(moveBlock(state, 0, 1))).toBe("乙/甲/丙");
    expect(order(moveBlock(state, 2, 1))).toBe("甲/丙/乙");
    expect(moveBlock(state, 0, -1)).toBe(state);
    expect(moveBlock(state, 2, 3)).toBe(state);
  });

  it("AC-023-06 moves via the block menu and shortcuts and undoes each move in one step", async () => {
    vi.spyOn(window, "scrollBy").mockImplementation(() => {});
    vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue({
      top: 20,
      left: 0,
      right: 10,
      bottom: 40,
    } as DOMRect);
    const mounted = mountLyoEditor({
      docId: "f023-move",
      initialSnapshot: paragraphs("甲", "乙", "丙").toJSON(),
    });
    await hydrate();
    const view = mounted.view();
    const order = () =>
      view.state.doc.textBetween(0, view.state.doc.content.size, "/");
    act(() => {
      select(view, 1);
      view.dom.firstElementChild?.dispatchEvent(
        new MouseEvent("pointermove", { bubbles: true }),
      );
    });
    act(() =>
      mounted.host
        .querySelector<HTMLButtonElement>('button[aria-label="块操作"]')
        ?.click(),
    );
    const menu = mounted.host.querySelector(".lyo-editor__block-menu");
    const down = [...(menu?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent?.trim() === "下移",
    );
    expect(down).toBeDefined();
    act(() => down?.click());
    expect(order()).toBe("乙/甲/丙");
    act(() => press(view, "z", { ctrlKey: true }));
    expect(order()).toBe("甲/乙/丙");
    await hydrate();

    act(() => select(view, 1));
    const modShift = { ctrlKey: true, shiftKey: true };
    act(() => press(view, "ArrowUp", modShift));
    expect(order()).toBe("甲/乙/丙");
    act(() => press(view, "ArrowDown", modShift));
    expect(order()).toBe("乙/甲/丙");
    act(() => press(view, "ArrowDown", modShift));
    expect(order()).toBe("乙/丙/甲");
    act(() => press(view, "ArrowDown", modShift));
    expect(order()).toBe("乙/丙/甲");
    act(() => press(view, "z", { ctrlKey: true }));
    expect(order()).toBe("乙/甲/丙");
    await hydrate();
    act(() => select(view, view.state.doc.child(0).nodeSize + 1));
    act(() => press(view, "ArrowUp", modShift));
    expect(order()).toBe("甲/乙/丙");
  });

  it("AC-017-09 keeps floating chrome free of forbidden layout elements", async () => {
    const mounted = mountLyoEditor({ docId: "f017-dom" });
    await hydrate();
    expect(
      mounted.host.querySelector(
        ".lyo-editor__shell h2, .lyo-editor__shell ul, .lyo-editor__shell li",
      ),
    ).toBeNull();
  });
});

function fixtureRect(
  left: number,
  top: number,
  width: number,
  height: number,
): Rect {
  return {
    top,
    left,
    width,
    height,
    right: left + width,
    bottom: top + height,
  };
}

function codeSnapshot(text: string, language = "plaintext") {
  return {
    type: "code_block",
    attrs: { language },
    ...(text ? { content: [{ type: "text", text }] } : {}),
  };
}

function editorSnapshot(...content: object[]) {
  return { type: "doc", content };
}

function requiredElement<T extends HTMLElement>(
  root: ParentNode,
  selector: string,
): T {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Missing element: ${selector}`);
  return element;
}

describe("F-020 editor menus and blocks", () => {
  beforeEach(() => {
    vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  });
  it("AC-020-01 flips vertically and horizontally, clamps and limits height", () => {
    const boundary = fixtureRect(40, 60, 300, 240);
    const floating = { width: 100, height: 60 };
    const position = (
      anchor: Rect,
      placement: "bottom-start" | "right-start",
      fallback: "top-start" | "left-start",
      height = 60,
    ) =>
      computePosition({
        anchor,
        boundary,
        placement,
        fallbacks: [fallback],
        floating: { ...floating, height },
      });
    expect(
      position(fixtureRect(50, 260, 20, 20), "bottom-start", "top-start"),
    ).toEqual({ left: 50, top: 194, placement: "top-start" });
    expect(
      position(fixtureRect(328, 150, 15, 10), "bottom-start", "top-start").left,
    ).toBe(232);
    expect(
      position(fixtureRect(40, 150, 15, 10), "bottom-start", "top-start").left,
    ).toBe(48);
    expect(
      position(fixtureRect(55, 150, 20, 20), "bottom-start", "top-start", 170),
    ).toEqual({ left: 55, top: 68, placement: "bottom-start", maxHeight: 224 });
    expect(
      position(fixtureRect(270, 150, 40, 30), "right-start", "left-start"),
    ).toEqual({ left: 164, top: 150, placement: "left-start" });

    const outer = document.body.appendChild(document.createElement("div"));
    const inner = outer.appendChild(document.createElement("div"));
    const editor = inner.appendChild(document.createElement("div"));
    disposals.push(() => outer.remove());
    outer.style.overflow = "auto";
    inner.style.overflow = "scroll";
    vi.spyOn(outer, "getBoundingClientRect").mockReturnValue(
      fixtureRect(25, 40, 305, 435) as DOMRect,
    );
    vi.spyOn(inner, "getBoundingClientRect").mockReturnValue(
      fixtureRect(15, 70, 235, 590) as DOMRect,
    );
    expect(visibleBoundary(editor)).toEqual(fixtureRect(25, 70, 225, 405));
  });

  it("AC-020-01 opens one submenu at a time with keyboard and pointer, applies a color, and moves down", async () => {
    vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue(
      fixtureRect(100, 50, 10, 24) as DOMRect,
    );
    const mounted = mountLyoEditor({
      docId: "menus",
      initialSnapshot: paragraphs("第一", "第二").toJSON(),
    });
    await hydrate();
    const view = mounted.view();
    act(() => select(view, 1));
    const menuButton = requiredElement<HTMLButtonElement>(
      mounted.host,
      'button[aria-label="块操作"]',
    );
    act(() => menuButton.click());
    const menu = requiredElement(mounted.host, ".lyo-editor__block-menu");
    expect(menu.style.visibility).toBe("visible");
    expect(menu.querySelectorAll(".lyo-editor__block-row")).toHaveLength(7);
    const key = (value: string) =>
      act(() =>
        menu.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: value,
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
    key("ArrowRight");
    expect(
      menu.querySelector('[aria-label="转换为"] [aria-checked="true"]')
        ?.textContent,
    ).toContain("文本");
    key("ArrowLeft");
    expect(menu.querySelector(".lyo-editor__block-submenu")).toBeNull();

    const color = requiredElement(menu, '[data-submenu="color"]');
    act(() =>
      color.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })),
    );
    await act(() => new Promise((ready) => setTimeout(ready, 130)));
    const panel = requiredElement(menu, ".lyo-editor__block-colors");
    expect(panel.querySelectorAll("button")).toHaveLength(16);
    expect(
      menu.querySelectorAll('[aria-current="true"].lyo-editor__block-row'),
    ).toHaveLength(1);
    act(() =>
      requiredElement<HTMLButtonElement>(
        panel,
        '[data-kind="text"][data-color="red"]',
      ).click(),
    );
    expect(view.state.doc.firstChild?.firstChild?.marks[0]?.attrs.color).toBe(
      "red",
    );
    act(() => menuButton.click());
    const down = [
      ...mounted.host.querySelectorAll<HTMLButtonElement>(
        ".lyo-editor__block-row",
      ),
    ].find((button) => button.textContent === "下移");
    expect(down).toBeDefined();
    act(() => down?.click());
    expect(view.state.doc.firstChild?.textContent).toBe("第二");
  });

  it("AC-020-01 hides the pill during mouse selection and dismisses unmatched slash input", async () => {
    vi.spyOn(EditorView.prototype, "posAtCoords").mockReturnValue(null);
    const mounted = mountLyoEditor({
      docId: "select",
      initialSnapshot: paragraphs("选区").toJSON(),
    });
    await hydrate();
    const view = mounted.view();
    act(() => {
      view.dom.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      select(view, 1, 3);
    });
    expect(mounted.host.querySelector(".lyo-pill")).toBeNull();
    act(() =>
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })),
    );
    expect(mounted.host.querySelector(".lyo-pill")).not.toBeNull();
    act(() => view.dispatch(view.state.tr.insertText("/zzz", 1, 3)));
    expect(mounted.host.querySelector(".lyo-slash")?.textContent).toBe(
      "没有匹配的块",
    );
    act(() => typeText(view, "xx"));
    expect(mounted.host.querySelector(".lyo-slash")).not.toBeNull();
    act(() => typeText(view, "xx"));
    expect(mounted.host.querySelector(".lyo-slash")).toBeNull();
    expect(view.state.doc.textContent).toBe("/zzzxxxx");
  });

  it("AC-044-01 gives the block menu a stable active descendant and full keyboard loop", async () => {
    vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue(
      fixtureRect(100, 50, 10, 24) as DOMRect,
    );
    const mounted = mountLyoEditor({
      docId: "f044-block-menu",
      initialSnapshot: paragraphs("第一", "第二").toJSON(),
    });
    await hydrate();
    const view = mounted.view();
    act(() => select(view, 1));
    const trigger = requiredElement<HTMLButtonElement>(
      mounted.host,
      'button[aria-label="块操作"]',
    );
    act(() => trigger.click());
    const menu = requiredElement<HTMLDivElement>(
      mounted.host,
      ".lyo-editor__block-menu",
    );
    expect(document.activeElement).toBe(menu);
    const activeId = menu.getAttribute("aria-activedescendant");
    expect(activeId).toMatch(/^lyo-block-menu-/);
    const active = activeId ? document.getElementById(activeId) : null;
    expect(active?.getAttribute("aria-current")).toBe("true");
    expect(active?.getAttribute("aria-label")).toContain("当前");
    const key = (key: string) =>
      act(() =>
        menu.dispatchEvent(
          new KeyboardEvent("keydown", {
            key,
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
    key("End");
    const endId = menu.getAttribute("aria-activedescendant");
    expect(endId).not.toBe(activeId);
    key("Home");
    expect(menu.getAttribute("aria-activedescendant")).toBe(activeId);
    key("Escape");
    expect(document.activeElement).toBe(trigger);
  });

  it.each([
    codeSnapshot("first"),
    {
      type: "diagram",
      attrs: { engine: "mermaid", source: "flowchart TD\nA-->B" },
    },
  ])(
    "AC-020-02 adds one trailing paragraph and undoes it after $type",
    async (block) => {
      vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue(
        fixtureRect(30, 20, 10, 20) as DOMRect,
      );
      const onLocalUpdate = vi.fn();
      const mounted = mountLyoEditor({
        docId: "tail",
        initialSnapshot: editorSnapshot(block),
        onLocalUpdate,
      });
      await hydrate();
      const view = mounted.view();
      const tail = requiredElement(mounted.host, ".lyo-editor__tail");
      const click = () =>
        act(() =>
          tail.dispatchEvent(
            new MouseEvent("mousedown", {
              bubbles: true,
              cancelable: true,
            }),
          ),
        );
      const initial = view.state.doc.toJSON();
      expect(view.dom.contains(tail)).toBe(false);
      click();
      expect(view.state.doc.childCount).toBe(2);
      expect(view.state.selection.$from.parent.type.name).toBe("paragraph");
      click();
      expect(view.state.doc.childCount).toBe(2);
      expect(onLocalUpdate).toHaveBeenCalledOnce();
      act(() => press(view, "z", { ctrlKey: true }));
      await hydrate();
      expect(view.state.doc.toJSON()).toEqual(initial);
    },
  );

  it("AC-020-02 uses ArrowRight to move out of code and gapcursor to exit atoms", async () => {
    vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue(
      fixtureRect(30, 20, 10, 20) as DOMRect,
    );
    const mounted = mountLyoEditor({
      docId: "keys",
      initialSnapshot: editorSnapshot(
        codeSnapshot("  hi"),
        paragraphs("").child(0).toJSON(),
      ),
    });
    await hydrate();
    const view = mounted.view();
    act(() => select(view, 5));
    act(() => press(view, "ArrowRight"));
    expect(view.state.selection.$from.parent.type.name).toBe("paragraph");
    act(() => {
      const atom = view.state.schema.nodes.horizontal_rule.create();
      const tr = view.state.tr.replaceWith(
        0,
        view.state.doc.content.size,
        atom,
      );
      view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, 0)));
      press(view, "ArrowDown");
    });
    expect(view.state.selection).toBeInstanceOf(GapCursor);
    act(() => {
      view.dispatch(
        view.state.tr.setSelection(NodeSelection.create(view.state.doc, 0)),
      );
      press(view, "Enter");
    });
    expect(view.state.doc.lastChild?.type.name).toBe("paragraph");
  });

  it("AC-025-01 keeps repeated Enter and Shift-Enter in code, then exits with Mod-Enter or ArrowDown", async () => {
    vi.spyOn(EditorView.prototype, "endOfTextblock").mockReturnValue(false);
    vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue(
      fixtureRect(30, 20, 10, 20) as DOMRect,
    );
    const mounted = mountLyoEditor({
      docId: "code-newlines",
      initialSnapshot: editorSnapshot(codeSnapshot("  first")),
    });
    await hydrate();
    const view = mounted.view();
    act(() => {
      select(view, 8);
      for (const key of ["Enter", "Enter", "Enter", "Enter"])
        expect(press(view, key).defaultPrevented).toBe(true);
      press(view, "Enter", { shiftKey: true });
      typeText(view, "last");
    });
    expect(view.state.doc.childCount).toBe(1);
    expect(view.state.doc.firstChild?.textContent).toBe(
      `  first${"\n  ".repeat(5)}last`,
    );
    expect(view.state.selection.$from.parent.type.name).toBe("code_block");
    const original = view.state.doc.toJSON();
    act(() => press(view, "Enter", { metaKey: true }));
    expect(view.state.selection.$from.parent.type.name).toBe("paragraph");
    act(() => press(view, "z", { metaKey: true }));
    await hydrate();
    expect(view.state.doc.toJSON()).toEqual(original);

    act(() => select(view, 4));
    act(() => expect(press(view, "ArrowDown").defaultPrevented).toBe(false));
    expect(view.state.doc.toJSON()).toEqual(original);
    act(() => {
      select(view, (view.state.doc.firstChild?.nodeSize ?? 0) - 3);
      press(view, "ArrowDown");
    });
    expect(view.state.doc.childCount).toBe(2);
    expect(view.state.selection.$from.parent).toBe(view.state.doc.lastChild);
    act(() => press(view, "z", { metaKey: true }));
    await hydrate();
    expect(view.state.doc.toJSON()).toEqual(original);
  });

  it("AC-025-01 crosses to the next block and inserts before the first code block in a container", () => {
    const code = editorSchema.node("code_block", null, [
      editorSchema.text("one\ntwo"),
    ]);
    const paragraph = editorSchema.node("paragraph", null, [
      editorSchema.text("next"),
    ]);
    const quote = editorSchema.node("blockquote", null, [code, paragraph]);
    const doc = editorSchema.node("doc", null, [quote]);
    let state = EditorState.create({
      doc,
      selection: TextSelection.create(doc, 7),
    });
    expect(
      runKeyAction("ArrowDown", state, (tr) => {
        state = state.apply(tr);
      }),
    ).toBe(true);
    expect(state.doc).toBe(doc);
    expect(state.selection.$from.parent).toBe(paragraph);
    expect(state.selection.$from.parentOffset).toBe(0);
    state = state.apply(state.tr.setSelection(TextSelection.create(doc, 3)));
    expect(
      runKeyAction("ArrowUp", state, (tr) => {
        state = state.apply(tr);
      }),
    ).toBe(true);
    expect(state.doc.firstChild?.firstChild?.type.name).toBe("paragraph");
    expect(state.doc.firstChild?.child(1)).toBe(code);
    expect(state.selection.$from.parent).toBe(state.doc.firstChild?.firstChild);
  });

  it("AC-020-03 edits language and wrap through Loro, copies source and blocks corrections", async () => {
    const clipboard = { writeText: vi.fn(async () => {}) };
    vi.stubGlobal(
      "navigator",
      Object.assign(Object.create(window.navigator), { clipboard }),
    );
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: clipboard,
    });
    disposals.push(() => Reflect.deleteProperty(window.navigator, "clipboard"));
    const onLocalUpdate = vi.fn<(read: () => Uint8Array) => void>();
    const mounted = mountLyoEditor({
      docId: "code-actions",
      initialSnapshot: editorSnapshot(codeSnapshot("print(1)", "py")),
      onLocalUpdate,
    });
    await hydrate();
    const view = mounted.view();
    const pre = requiredElement(mounted.host, ".lyo-code pre");
    const code = requiredElement(pre, "code");
    const language = requiredElement<HTMLButtonElement>(
      mounted.host,
      '[aria-label="代码语言"]',
    );
    expect(language.textContent).toBe("Python ▾");
    expect(view.state.doc.firstChild?.attrs.language).toBe("py");
    act(() => language.click());
    const menu = requiredElement(mounted.host, '[aria-label="选择代码语言"]');
    expect(menu.querySelectorAll('[role="menuitemradio"]')).toHaveLength(22);
    const input = requiredElement<HTMLInputElement>(
      menu,
      'input[type="search"]',
    );
    act(() => {
      input.value = "rs";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(menu.querySelector('[role="menuitemradio"]')?.textContent).toBe(
      "Rust",
    );
    act(() =>
      requiredElement<HTMLButtonElement>(
        menu,
        '[role="menuitemradio"]',
      ).click(),
    );
    expect(view.state.doc.firstChild?.attrs.language).toBe("rust");
    expect(onLocalUpdate).toHaveBeenCalledOnce();
    const replica = createLoroSession().doc;
    const updated = onLocalUpdate.mock.lastCall?.[0]?.();
    if (!updated) throw new Error("Language change did not reach Loro");
    replica.import(updated);
    expect(JSON.stringify(replica.toJSON())).toContain('"language":"rust"');
    act(() => press(view, "z", { ctrlKey: true }));
    await hydrate();
    expect(view.state.doc.firstChild?.attrs.language).toBe("py");
    const wrap = requiredElement<HTMLButtonElement>(
      mounted.host,
      ".lyo-code__actions [aria-pressed]",
    );
    act(() => wrap.click());
    expect(view.state.doc.firstChild?.attrs.wrap).toBe(true);
    expect(pre.dataset.wrap).toBe("true");
    await act(async () =>
      requiredElement<HTMLButtonElement>(
        mounted.host,
        '[aria-label="复制"]',
      ).click(),
    );
    expect(clipboard.writeText).toHaveBeenCalledWith("print(1)");

    for (const element of [pre, code])
      for (const [attribute, value] of Object.entries({
        spellcheck: "false",
        autocorrect: "off",
        autocapitalize: "off",
        autocomplete: "off",
        translate: "no",
        "data-gramm": "false",
      }))
        expect(element.getAttribute(attribute)).toBe(value);
    const replacement = new InputEvent("beforeinput", {
      inputType: "insertReplacementText",
      cancelable: true,
      bubbles: true,
    });
    code.dispatchEvent(replacement);
    expect(replacement.defaultPrevented).toBe(true);
    act(() => {
      select(view, 9);
      typeText(view, "“x”—‘y’…");
      press(view, "a", { ctrlKey: true });
    });
    expect(view.state.doc.textContent).toBe("print(1)\"x\"--'y'...");
    expect(view.state.selection.from).toBe(1);
    expect(view.state.selection.to).toBe(
      (view.state.doc.firstChild?.nodeSize as number) - 1,
    );
  });

  it("AC-020-04 decorates loaded languages without changing the document or selection and skips oversized code", async () => {
    const mounted = mountLyoEditor({
      docId: "syntax",
      initialSnapshot: editorSnapshot(
        codeSnapshot('def function():\n  # note\n  return "ok"', "py"),
        codeSnapshot(`return ${"a".repeat(50_000)}`, "javascript"),
      ),
    });
    await hydrate();
    const view = mounted.view();
    act(() => select(view, 2, 4));
    const json = view.state.doc.toJSON();
    const selection = view.state.selection.toJSON();
    await vi.waitFor(() =>
      expect(view.dom.querySelector(".lyo-tok-keyword")?.textContent).toBe(
        "def",
      ),
    );
    expect(view.dom.querySelector(".lyo-tok-comment")?.textContent).toBe(
      "# note",
    );
    expect(view.dom.querySelector(".lyo-tok-string")?.textContent).toBe('"ok"');
    expect(
      view.dom
        .querySelectorAll(".lyo-code")[1]
        ?.querySelector('[class^="lyo-tok-"]'),
    ).toBeNull();
    expect(view.state.doc.toJSON()).toEqual(json);
    expect(view.state.selection.toJSON()).toEqual(selection);
    act(() => view.dispatch(view.state.tr.insertText("def ", 1, 5)));
    expect(view.dom.querySelector(".lyo-tok-keyword")?.textContent).toBe("def");
  });
});

describe("F-021 attachment cards and F-025 images", () => {
  function attachBridge() {
    vi.stubGlobal("crypto", webcrypto);
    const bridge = new InMemoryHostBridge(() => createLoroSession().doc);
    return {
      bridge,
      attachments: {
        putAttachment: vi.fn(bridge.putAttachment.bind(bridge)),
        readAttachment: vi.fn(bridge.readAttachment.bind(bridge)),
        getAttachmentMeta: bridge.getAttachmentMeta.bind(bridge),
        openAttachment: bridge.openAttachment.bind(bridge),
        downloadAttachment: bridge.downloadAttachment.bind(bridge),
        revealAttachment: bridge.revealAttachment.bind(bridge),
        onDownload: vi.fn(),
        onError: vi.fn(),
      },
    };
  }

  function fileList(...files: File[]): FileList {
    return Object.assign(files, {
      item: (index: number) => files[index] ?? null,
    });
  }

  function choose(input: HTMLInputElement, file: File) {
    Object.defineProperty(input, "files", {
      value: fileList(file),
      configurable: true,
    });
    act(() => input.dispatchEvent(new Event("change", { bubbles: true })));
  }

  function transferEvent(
    target: Element,
    type: "paste" | "drop" | "dragenter",
    files: FileList,
  ) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true });
    Object.defineProperty(
      event,
      type === "paste" ? "clipboardData" : "dataTransfer",
      {
        value: { files, types: ["Files"], getData: () => "" },
      },
    );
    act(() => target.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
  }

  it("AC-025-05 renders local images with shared blob URLs and keeps external sources inert", async () => {
    const { attachments, bridge } = attachBridge();
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCY0AAAAASUVORK5CYII=";
    const file = new File(
      [Uint8Array.from(atob(png), (char) => char.charCodeAt(0))],
      "本地.png",
      { type: "image/png" },
    );
    const createObjectURL = vi.fn(() => "blob:lyo-test");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = createObjectURL;
        static revokeObjectURL = revokeObjectURL;
      },
    );
    const load = vi.spyOn(HTMLImageElement.prototype, "src", "set");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const address = "https:" + "//example.test/photo.png";
    const initialSnapshot = editorSnapshot(
      { type: "image", attrs: { src: "", width: 120, align: "right" } },
      { type: "image", attrs: { src: address } },
      { type: "image", attrs: { src: `data:image/png;base64,${png}` } },
    );
    const props = { docId: "local-images", initialSnapshot, attachments };
    const mounted = mountLyoEditor(props);
    await hydrate();
    const view = mounted.view();
    const card = requiredElement(
      mounted.host,
      '.lyo-image[data-state="empty"]',
    );
    const button = requiredElement<HTMLButtonElement>(
      card,
      ".lyo-image__upload",
    );
    const input = requiredElement<HTMLInputElement>(card, "input");
    const picker = vi.spyOn(input, "click").mockImplementation(() => {});
    expect(card.textContent).toContain("添加图片");
    expect(input.accept).toBe("image/*");
    mounted.render({ ...props, readOnly: true });
    expect(button.hidden).toBe(true);
    act(() => button.click());
    expect(picker).not.toHaveBeenCalled();
    mounted.render(props);
    expect(button.hidden).toBe(false);
    act(() => button.click());
    expect(picker).toHaveBeenCalledOnce();
    choose(input, new File(["pdf"], "test.pdf", { type: "application/pdf" }));
    expect(attachments.onError).toHaveBeenCalledWith(
      new Error("请选择图片文件"),
    );
    const tooLarge = new File([], "large.png", { type: "image/png" });
    Object.defineProperty(tooLarge, "size", { value: 50 * 1024 * 1024 + 1 });
    choose(input, tooLarge);
    expect(attachments.onError).toHaveBeenCalledWith(
      new Error("附件超过 50 MB 上限"),
    );
    attachments.putAttachment.mockRejectedValueOnce(new Error("保存失败"));
    choose(input, file);
    await act(async () => {
      await vi.waitFor(() =>
        expect(attachments.onError).toHaveBeenCalledWith(new Error("保存失败")),
      );
    });
    expect(view.state.doc.firstChild?.attrs.src).toBe("");
    choose(input, file);
    await act(async () => {
      await vi.waitFor(() =>
        expect(card.querySelector("img")?.src).toBe("blob:lyo-test"),
      );
    });
    const image = requiredElement<HTMLImageElement>(card, "img");
    const src = view.state.doc.firstChild?.attrs.src;
    expect(src).toMatch(/^cas:[a-f0-9]{64}$/);
    expect(image.alt).toBe(file.name);
    expect(image.width).toBe(120);
    expect(card.dataset.align).toBe("right");
    expect(attachments.readAttachment).toHaveBeenCalledExactlyOnceWith(
      src.slice(4),
    );
    expect((await bridge.getAttachmentMeta(src.slice(4)))?.mime).toBe(
      "image/png",
    );
    expect(
      requiredElement(mounted.host, '.lyo-image[data-state="external"]')
        .textContent,
    ).toContain(`外部图片未加载${address}`);
    expect(load).not.toHaveBeenCalledWith(address);
    expect(fetch).not.toHaveBeenCalled();
    expect(view.dom.querySelector('img[src^="data:image/"]')).not.toBeNull();

    await act(async () => {
      const tr = view.state.tr.insert(
        view.state.doc.content.size,
        view.state.schema.nodes.image.create({
          src: src.replace("cas:", "cas://"),
        }),
      );
      view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, 0)));
    });
    expect(card.classList.contains("ProseMirror-selectednode")).toBe(true);
    expect(view.dom.querySelectorAll('img[src="blob:lyo-test"]')).toHaveLength(
      2,
    );
    expect(createObjectURL).toHaveBeenCalledOnce();
    act(() => view.dispatch(view.state.tr.delete(0, 1)));
    expect(revokeObjectURL).not.toHaveBeenCalled();
    act(() =>
      view.dispatch(
        view.state.tr.delete(
          view.state.doc.content.size - 1,
          view.state.doc.content.size,
        ),
      ),
    );
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:lyo-test");
  });

  it("AC-025-05 shows a loading skeleton and handles a missing local blob", async () => {
    const { attachments } = attachBridge();
    let failRead: (error: Error) => void = () => {};
    attachments.readAttachment.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        failRead = reject;
      }),
    );
    const initialSnapshot = editorSnapshot({
      type: "image",
      attrs: { src: `cas:${"0".repeat(64)}` },
    });
    const mounted = mountLyoEditor({
      docId: "missing-image",
      initialSnapshot,
      attachments,
    });
    const card = requiredElement(
      mounted.host,
      '.lyo-image[data-state="loading"]',
    );
    expect(card.querySelector("img")).toBeNull();
    await act(async () => failRead(new Error("无法读取本机附件")));
    expect(card.dataset.state).toBe("error");
    expect(card.textContent).toContain("图片无法加载");
  });

  it("AC-025-06 opens the image picker immediately after the slash command and keeps the empty card on cancel", async () => {
    const { attachments } = attachBridge();
    const mounted = mountLyoEditor({ docId: "slash-image", attachments });
    await hydrate();
    const view = mounted.view();
    const picker = vi
      .spyOn(HTMLInputElement.prototype, "click")
      .mockImplementation(() => {});
    act(() => {
      typeText(view, "/图片");
      press(view, "Enter");
    });
    expect(view.state.doc.firstChild?.type.name).toBe("image");
    expect(view.state.doc.firstChild?.attrs.src).toBe("");
    expect(picker).toHaveBeenCalledOnce();
    expect(picker.mock.contexts[0]).toBe(
      mounted.host.querySelector('.lyo-image input[type="file"]'),
    );
    expect(
      requiredElement(mounted.host, '.lyo-image[data-state="empty"]')
        .textContent,
    ).toContain("添加图片");
  });

  it.each(["paste", "drop"] as const)(
    "AC-025-06 inserts images and attachments from %s in one undo step",
    async (eventType) => {
      const { attachments } = attachBridge();
      vi.stubGlobal(
        "URL",
        class extends URL {
          static createObjectURL = vi.fn(() => "blob:lyo-test");
          static revokeObjectURL = vi.fn();
        },
      );
      const initialSnapshot = paragraphs("文字").toJSON();
      const mounted = mountLyoEditor({
        docId: "file-transfer",
        initialSnapshot,
        attachments,
      });
      await hydrate();
      const view = mounted.view();
      act(() => select(view, 3));
      vi.spyOn(EditorView.prototype, "posAtCoords").mockReturnValue({
        pos: 4,
        inside: -1,
      });
      const picture = new File(["img"], "test.png", { type: "image/png" });
      const pdf = new File(["pdf"], "test.pdf", { type: "application/pdf" });
      transferEvent(view.dom, eventType, fileList(picture, pdf));
      await act(async () => {
        await vi.waitFor(() =>
          expect(view.state.doc.lastChild?.type.name).toBe("file_attachment"),
        );
      });
      expect(view.state.doc.child(1).type.name).toBe("image");
      expect(view.state.doc.child(1).attrs).toMatchObject({
        src: expect.stringMatching(/^cas:[0-9a-f]{64}$/),
        alt: picture.name,
      });
      expect(view.state.doc.child(2).attrs.name).toBe(pdf.name);
      expect(attachments.putAttachment).toHaveBeenCalledTimes(2);
      act(() => press(view, "z", { metaKey: true }));
      expect(view.state.doc.toJSON()).toEqual(initialSnapshot);
    },
  );

  it("AC-021-03 opens the picker on new slash insertion and saves, opens, downloads, replaces and deletes", async () => {
    const { bridge, attachments } = attachBridge();
    const picker = vi
      .spyOn(HTMLInputElement.prototype, "click")
      .mockImplementation(() => {});
    const mounted = mountLyoEditor({ docId: "attach", attachments });
    await hydrate();
    const view = mounted.view();
    act(() => view.dispatch(view.state.tr.insertText("/fj")));
    act(() =>
      view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(picker).toHaveBeenCalledTimes(1);
    const card = requiredElement(mounted.host, ".lyo-attachment");
    expect(card.dataset.state).toBe("empty");
    expect(card.textContent).toContain("选择文件，或拖拽到这里");
    expect(view.state.doc.firstChild?.attrs).toMatchObject({
      id: "",
      name: "",
      size: 0,
    });
    const input = requiredElement<HTMLInputElement>(card, 'input[type="file"]');
    act(() => requiredElement(card, ".lyo-attachment__stem").click());
    expect(picker).toHaveBeenCalledTimes(2);

    const file = new File(["abc"], "旅行记录.pdf", { type: "application/pdf" });
    choose(input, file);
    expect(card.dataset.state).toBe("uploading");
    expect(
      card.querySelector('[role="progressbar"]:not([hidden])'),
    ).not.toBeNull();
    expect(card.textContent).toContain("正在保存…");
    await act(async () => {
      await vi.waitFor(() => expect(card.dataset.state).toBe("available"));
    });
    const sha256 =
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(view.state.doc.firstChild?.attrs.id).toBe(sha256);
    expect(card.querySelector(".lyo-attachment__stem")?.textContent).toBe(
      "旅行记录",
    );
    expect(card.querySelector(".lyo-attachment__ext")?.textContent).toBe(
      ".pdf",
    );
    expect(card.querySelector(".lyo-attachment__info")?.textContent).toBe(
      "3 B · PDF",
    );
    expect(
      card.querySelector(".lyo-attachment__badge")?.getAttribute("data-tint"),
    ).toBe("red");

    act(() => card.click());
    expect(view.state.selection).toBeInstanceOf(NodeSelection);
    expect(card.classList.contains("ProseMirror-selectednode")).toBe(true);
    act(() =>
      card.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })),
    );
    expect(bridge.openedAttachments).toEqual([{ sha256, name: file.name }]);
    const cardButton = (label: string) =>
      Array.from(
        card.querySelectorAll<HTMLButtonElement>("button:not([hidden])"),
      ).find((button) => button.textContent === label) ??
      requiredElement<HTMLButtonElement>(card, `button[aria-label="${label}"]`);
    await act(async () => cardButton("打开").click());
    expect(bridge.openedAttachments).toHaveLength(2);
    await act(async () => cardButton("下载").click());
    expect(attachments.onDownload).toHaveBeenCalledWith(
      sha256,
      file.name,
      "/Downloads/旅行记录.pdf",
    );

    const menu = () => act(() => cardButton("附件操作").click());
    menu();
    await act(async () => cardButton("在 Finder 中显示").click());
    expect(bridge.revealedAttachments).toEqual([{ sha256, name: file.name }]);
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    menu();
    await act(async () => cardButton("复制文件名").click());
    expect(writeText).toHaveBeenCalledWith(file.name);

    menu();
    act(() => cardButton("替换文件").click());
    expect(picker).toHaveBeenCalledTimes(3);
    choose(input, new File(["replacement"], "行程.xlsx"));
    await act(async () => {
      await vi.waitFor(() => expect(card.dataset.state).toBe("available"));
    });
    expect(view.state.doc.firstChild?.attrs.name).toBe("行程.xlsx");
    menu();
    act(() => cardButton("删除").click());
    expect(mounted.host.querySelector(".lyo-attachment")).toBeNull();
    expect(await bridge.getAttachmentMeta(sha256)).toMatchObject({
      sha256,
      size: 3,
    });
    expect(attachments.onError).not.toHaveBeenCalled();
  });

  it("AC-021-03 shows missing files and never opens a file picker for stored placeholders", async () => {
    const { attachments } = attachBridge();
    const picker = vi
      .spyOn(HTMLInputElement.prototype, "click")
      .mockImplementation(() => {});
    const initialSnapshot = {
      type: "doc",
      content: [
        {
          type: "file_attachment",
          attrs: {
            id: "",
            name: "",
            mime: "application/octet-stream",
            size: 0,
          },
        },
        {
          type: "file_attachment",
          attrs: {
            id: "e".repeat(64),
            name: "远端.zip",
            mime: "application/zip",
            size: 1024,
          },
        },
      ],
    };
    const mounted = mountLyoEditor({
      docId: "missing-attachment",
      initialSnapshot,
      attachments,
    });
    await hydrate();
    const missing = requiredElement(
      mounted.host,
      '.lyo-attachment[data-state="missing"]',
    );
    expect(missing.textContent).toContain("文件尚未同步到本机");
    const visibleButtons = missing.querySelectorAll<HTMLButtonElement>(
      "button:not([hidden])",
    );
    expect(Array.from(visibleButtons, (button) => button.textContent)).toEqual([
      "删除",
    ]);
    expect(picker).not.toHaveBeenCalled();
    act(() => visibleButtons.item(0).click());
    expect(mounted.host.querySelector('[data-state="missing"]')).toBeNull();
  });

  it("AC-021-04 uploads multiple dropped files at the drop position and supports file paste", async () => {
    const { attachments } = attachBridge();
    const mounted = mountLyoEditor({
      docId: "transfer-attachments",
      initialSnapshot: paragraphs("第一段", "第二段").toJSON(),
      attachments,
    });
    await hydrate();
    const view = mounted.view();
    const position = view.state.doc.firstChild?.nodeSize ?? 0;
    vi.spyOn(EditorView.prototype, "posAtCoords").mockReturnValue({
      pos: position,
      inside: -1,
    });
    transferEvent(
      view.dom,
      "drop",
      fileList(new File(["one"], "一.txt"), new File(["two"], "二.txt")),
    );
    await act(async () => {
      await vi.waitFor(() =>
        expect(view.state.doc.child(2).attrs.name).toBe("二.txt"),
      );
    });
    expect(view.state.doc.child(0).textContent).toBe("第一段");
    expect(view.state.doc.child(1).attrs.name).toBe("一.txt");
    expect(view.state.doc.child(3).textContent).toBe("第二段");

    act(() =>
      view.dispatch(
        view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)),
      ),
    );
    transferEvent(view.dom, "paste", fileList(new File(["three"], "三.txt")));
    await act(async () => {
      await vi.waitFor(() =>
        expect(view.state.doc.lastChild?.attrs.name).toBe("三.txt"),
      );
    });
    expect(attachments.putAttachment).toHaveBeenCalledTimes(3);
  });

  it("AC-021-04 handles empty-card drag feedback and rejects >50 MB before any write or file read", async () => {
    const { attachments } = attachBridge();
    const mounted = mountLyoEditor({ docId: "large-attachment", attachments });
    await hydrate();
    const view = mounted.view();
    const file = new File([], "超限.dat");
    Object.defineProperty(file, "size", { value: 50 * 1024 * 1024 + 1 });
    const read = vi.spyOn(FileReader.prototype, "readAsArrayBuffer");
    transferEvent(view.dom, "paste", fileList(file));
    expect(view.state.doc.firstChild?.type.name).toBe("paragraph");
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    act(() => view.dispatch(view.state.tr.insertText("/fj")));
    act(() =>
      view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    const card = requiredElement(mounted.host, ".lyo-attachment");
    choose(requiredElement<HTMLInputElement>(card, "input"), file);
    expect(attachments.onError).toHaveBeenCalledWith(
      new Error("附件超过 50 MB 上限"),
    );
    expect(view.state.doc.firstChild?.attrs.id).toBe("");
    expect(attachments.putAttachment).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();

    const small = new File(["ok"], "正常.md");
    transferEvent(card, "dragenter", fileList(small));
    expect(card.textContent).toContain("松开以上传");
    transferEvent(card, "drop", fileList(small));
    await act(async () => {
      await vi.waitFor(() => expect(card.dataset.state).toBe("available"));
    });
    expect(view.state.doc.firstChild?.attrs.name).toBe("正常.md");
  });
});

describe("F-022 Markdown and toggle", () => {
  function pressSummary(
    summary: HTMLInputElement,
    key: string,
    start: number,
    end = start,
  ) {
    const event = new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      summary.focus();
      summary.setSelectionRange(start, end);
      summary.dispatchEvent(event);
    });
    return event;
  }

  it("AC-025-03 navigates between the toggle title, body, and surrounding blocks", async () => {
    const snapshot = editorSnapshot(
      paragraphs("前段").child(0).toJSON(),
      {
        type: "toggle",
        attrs: { summary: "标题", open: true },
        content: paragraphs("", "正文").toJSON().content,
      },
      paragraphs("后段").child(0).toJSON(),
    );
    const mounted = mountLyoEditor({
      docId: "toggle-keys",
      initialSnapshot: snapshot,
    });
    await hydrate();
    const view = mounted.view();
    const summary = requiredElement<HTMLInputElement>(
      mounted.host,
      ".lyo-toggle__summary",
    );
    const button = requiredElement<HTMLButtonElement>(
      mounted.host,
      ".lyo-toggle__chevron",
    );
    for (const key of ["ArrowDown", "ArrowRight"]) {
      expect(
        pressSummary(summary, key, summary.value.length).defaultPrevented,
      ).toBe(true);
      expect(view.state.selection.$from.parent).toBe(
        view.state.doc.child(1).firstChild,
      );
      expect(view.state.selection.$from.parentOffset).toBe(0);
    }
    act(() => press(view, "Backspace"));
    expect(document.activeElement).toBe(summary);
    expect(summary.selectionStart).toBe(summary.value.length);

    for (const key of ["ArrowUp", "ArrowLeft"]) {
      expect(pressSummary(summary, key, 0).defaultPrevented).toBe(true);
      expect(view.state.selection.$from.parent).toBe(view.state.doc.firstChild);
      expect(view.state.selection.$from.parentOffset).toBe(2);
    }
    expect(pressSummary(summary, "ArrowLeft", 1).defaultPrevented).toBe(false);
    expect(pressSummary(summary, "ArrowRight", 1).defaultPrevented).toBe(false);
    act(() => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(pressSummary(summary, "ArrowDown", 0).defaultPrevented).toBe(true);
    expect(view.state.selection.$from.parent).toBe(view.state.doc.lastChild);
    expect(view.state.selection.$from.parentOffset).toBe(0);
  });

  it("AC-025-03 handles both document edges around a collapsed toggle", async () => {
    const initialSnapshot = editorSnapshot({
      type: "toggle",
      attrs: { open: false, summary: "首块" },
      content: paragraphs("正文").toJSON().content,
    });
    const mounted = mountLyoEditor({ docId: "toggle-edges", initialSnapshot });
    await hydrate();
    const view = mounted.view();
    const summary = requiredElement<HTMLInputElement>(
      mounted.host,
      ".lyo-toggle__summary",
    );
    const original = view.state.doc;
    expect(pressSummary(summary, "ArrowUp", 0).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(summary);
    expect(view.state.doc).toBe(original);
    expect(
      pressSummary(summary, "ArrowRight", summary.value.length)
        .defaultPrevented,
    ).toBe(true);
    expect(view.state.doc.childCount).toBe(2);
    expect(view.state.doc.lastChild?.type.name).toBe("paragraph");
    expect(view.state.selection.$from.parent).toBe(view.state.doc.lastChild);
    act(() => press(view, "z", { metaKey: true }));
    expect(view.state.doc.eq(original)).toBe(true);
  });

  it.each(["标题", ""])(
    "AC-025-03 unwraps a nested toggle and restores it with one undo for summary %j",
    async (title) => {
      const children = [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "保留粗体", marks: [{ type: "bold" }] },
          ],
        },
        { type: "horizontal_rule" },
        ...paragraphs("第二段").toJSON().content,
      ];
      const initialSnapshot = editorSnapshot({
        type: "blockquote",
        content: [
          {
            type: "toggle",
            attrs: { open: false, summary: title || null },
            content: children,
          },
        ],
      });
      const mounted = mountLyoEditor({
        docId: "toggle-unwrap",
        initialSnapshot,
      });
      await hydrate();
      const view = mounted.view();
      const original = view.state.doc;
      const summary = requiredElement<HTMLInputElement>(
        mounted.host,
        ".lyo-toggle__summary",
      );
      if (title)
        expect(
          pressSummary(summary, "Backspace", 0, title.length).defaultPrevented,
        ).toBe(false);
      expect(pressSummary(summary, "Backspace", 0).defaultPrevented).toBe(true);
      const quote = view.state.doc.child(0);
      expect(quote.type.name).toBe("blockquote");
      expect(quote.firstChild?.textContent).toBe(title);
      expect(
        quote.content
          .cut(quote.child(0).nodeSize)
          .eq(original.child(0).child(0).content),
      ).toBe(true);
      expect(view.state.selection.$from.parent).toBe(quote.firstChild);
      expect(view.state.selection.$from.parentOffset).toBe(0);
      act(() => press(view, "z", { metaKey: true }));
      expect(view.state.doc.eq(original)).toBe(true);
    },
  );

  function domText(view: EditorView, text: string, meta?: string) {
    view.dom.dispatchEvent(
      new InputEvent("beforeinput", {
        bubbles: true,
        inputType: "insertText",
        data: text,
      }),
    );
    const tr = view.state.tr.insertText(text);
    if (meta) tr.setMeta(meta, true);
    view.dispatch(tr);
  }

  it.each(["> ", "》 ", "＞ ", ">　", "》　", "＞　", ">\u00a0"])(
    "AC-022-03 creates a quote for %j",
    (marker) => {
      const view = mountView();
      typeText(view, marker);
      expect(view.state.doc.firstChild?.type.name).toBe("blockquote");
      expect(view.state.doc.textContent).toBe("");
    },
  );

  it.each([
    ["#　", "heading"],
    ["-　", "bullet_list"],
    ["2.　", "ordered_list"],
    ["[x]　", "task_list"],
    ["```rust　", "code_block"],
    ["$$　", "math_block"],
  ])("AC-022-03 accepts full-width spaces in %s", (marker, type) => {
    const view = mountView();
    typeText(view, marker);
    expect(view.state.doc.firstChild?.type.name).toBe(type);
  });

  it("AC-022-04 converts local DOM transactions and reverses one conversion with Backspace", () => {
    const view = mountView(paragraphs(">"));
    select(view, 2);
    domText(view, " ");
    expect(view.state.doc.firstChild?.type.name).toBe("blockquote");
    expect(press(view, "Backspace").defaultPrevented).toBe(true);
    expect(view.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(view.state.doc.textContent).toBe("> ");

    const inline = mountView(paragraphs("**加粗*"));
    select(inline, 6);
    domText(inline, "*");
    expect(inline.state.doc.firstChild?.firstChild?.marks[0]?.type.name).toBe(
      "bold",
    );
    expect(press(inline, "Backspace").defaultPrevented).toBe(true);
    expect(inline.state.doc.textContent).toBe("**加粗**");
  });

  it.each([
    ["》　正文", "blockquote"],
    ["**中文**", "paragraph"],
  ])(
    "AC-022-04 applies committed IME input in the same microtask checkpoint for %s",
    async (text, type) => {
      const view = mountView();
      view.dom.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true }),
      );
      domText(view, text);
      expect(view.state.doc.firstChild?.type.name).toBe("paragraph");
      expect(view.state.doc.textContent).toBe(text);
      view.dom.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
      const result = view.state.doc.firstChild;
      expect(result?.type.name).toBe(type);
      expect(result?.textContent).toBe(type === "paragraph" ? "中文" : "正文");
      if (type === "paragraph")
        expect(result?.firstChild?.marks[0]?.type.name).toBe("bold");
    },
  );

  it("AC-022-04 limits fallback to typing and leaves code and paste literal", () => {
    const view = mountView(parseMarkdown("```\n\n```"));
    typeText(view, "**literal**");
    domText(view, " > ");
    expect(view.state.doc.firstChild?.type.name).toBe("code_block");
    expect(view.state.doc.textContent).toBe("**literal** > ");

    const pasted = mountView();
    domText(pasted, "> ", "paste");
    expect(pasted.state.doc.firstChild?.type.name).toBe("paragraph");

    const imported = mountView();
    imported.dispatch(imported.state.tr.insertText("> "));
    expect(imported.state.doc.firstChild?.type.name).toBe("paragraph");
  });

  it("AC-022-05 inserts and edits a toggle, moves focus and undoes the disclosure", async () => {
    const mounted = mountLyoEditor({ docId: "toggle" });
    await hydrate();
    const view = mounted.view();
    act(() => {
      typeText(view, "/toggle");
      press(view, "Enter");
    });
    const toggle = view.dom.querySelector<HTMLDivElement>(
      'div[data-type="toggle"]',
    );
    const summary = toggle?.querySelector<HTMLInputElement>("input");
    const button = toggle?.querySelector<HTMLButtonElement>("button");
    const body = toggle?.querySelector<HTMLElement>("[data-toggle-body]");
    if (!toggle || !summary || !button || !body)
      throw new Error("Toggle controls missing");
    expect(view.dom.querySelector("details")).toBeNull();
    expect(summary.placeholder).toBe("折叠标题");
    expect(document.activeElement).toBe(summary);
    act(() => {
      summary.value = "标题";
      summary.dispatchEvent(new InputEvent("input", { bubbles: true }));
    });
    expect(view.state.doc.firstChild?.attrs.summary).toBe("标题");
    act(() => button.click());
    expect(body.hidden).toBe(true);
    expect(view.state.selection).toBeInstanceOf(NodeSelection);
    act(() => {
      press(view, "z", { metaKey: true });
    });
    expect(view.state.doc.firstChild?.attrs.open).toBe(true);
    expect(body.hidden).toBe(false);

    act(() => {
      summary.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.activeElement).toBe(view.dom);
    expect(view.state.selection.$from.parent.type.name).toBe("paragraph");
    act(() => {
      press(view, "Backspace");
    });
    expect(document.activeElement).toBe(summary);
    expect(view.state.doc.firstChild?.type.name).toBe("toggle");

    act(() => {
      view.dispatch(
        view.state.tr.setSelection(NodeSelection.create(view.state.doc, 0)),
      );
      press(view, "Delete");
    });
    expect(view.state.doc.firstChild?.type.name).toBe("paragraph");
  });

  it("AC-022-05 parses legacy and editable toggle DOM and serializes an accessible summary", () => {
    const dom = document.createElement("div");
    dom.innerHTML =
      '<details data-type="toggle" data-summary="旧标题" open><p>旧正文</p></details><div data-type="toggle" data-summary="新标题" data-open="false"><div data-toggle-body><p>新正文</p></div></div>';
    const parsed = DOMParser.fromSchema(editorSchema).parse(dom);
    expect(parsed.child(0).attrs).toMatchObject({
      open: true,
      summary: "旧标题",
    });
    expect(parsed.child(1).attrs).toMatchObject({
      open: false,
      summary: "新标题",
    });
    const html = document.createElement("div");
    html.append(
      DOMSerializer.fromSchema(editorSchema).serializeFragment(parsed.content),
    );
    expect(html.querySelector("details > summary")?.textContent).toBe("旧标题");
    expect(DOMParser.fromSchema(editorSchema).parse(html).eq(parsed)).toBe(
      true,
    );
  });

  it("AC-022-07 routes editor selection formats and block conversion through the bridge", async () => {
    const showContextMenu = vi
      .fn<NonNullable<LyoEditorProps["showContextMenu"]>>()
      .mockResolvedValue("bold");
    const mounted = mountLyoEditor({ docId: "editor-menu", showContextMenu });
    await hydrate();
    const view = mounted.view();
    await act(async () => {
      typeText(view, "选中文本");
      select(view, 1, 5);
      const event = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 20,
        clientY: 30,
      });
      view.dom.querySelector("p")?.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    });
    expect(showContextMenu).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ label: "剪切", enabled: true }),
        expect.objectContaining({ label: "粘贴" }),
        expect.objectContaining({ label: "加粗" }),
        expect.objectContaining({
          label: "转换为",
          submenu: expect.arrayContaining([
            expect.objectContaining({ label: "引用" }),
          ]),
        }),
        expect.objectContaining({ label: "删除块" }),
      ]),
      { x: 20, y: 30 },
    );
    expect(view.state.doc.firstChild?.firstChild?.marks[0]?.type.name).toBe(
      "bold",
    );
  });
});

describe("F-026 IME and editor colors", () => {
  beforeEach(() => {
    vi.spyOn(window, "scrollBy").mockImplementation(() => {});
    vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue(
      new DOMRect(24, 24, 4, 16),
    );
  });

  function composition(view: EditorView, type: "start" | "end") {
    view.dom.dispatchEvent(
      new CompositionEvent(`composition${type}`, { bubbles: true }),
    );
  }

  it("AC-026-01 keeps slash results stable until the Chinese query commits", async () => {
    const mounted = mountLyoEditor({ docId: "f026-slash" });
    await hydrate();
    const view = mounted.view();
    const items = () =>
      Array.from(mounted.host.querySelectorAll(".lyo-slash [role=menuitem]"));
    act(() => typeText(view, "/"));
    const originalItems = items().map((item) => item.textContent);
    expect(originalItems.length).toBeGreaterThan(1);
    act(() => {
      composition(view, "start");
      expect(view.composing).toBe(true);
      view.dispatch(
        view.state.tr.insertText("ti'shi").setMeta("composition", 1),
      );
      expect(press(view, "Enter", { isComposing: true }).defaultPrevented).toBe(
        false,
      );
      expect(view.state.doc.textContent).toBe("/ti'shi");
    });
    expect(items().map((item) => item.textContent)).toEqual(originalItems);
    await act(async () => {
      view.dispatch(
        view.state.tr
          .insertText("提示", 2, view.state.selection.from)
          .setMeta("composition", 1),
      );
      composition(view, "end");
    });
    expect(view.composing).toBe(false);
    expect(items().map((item) => item.textContent)).toEqual(["提示框"]);
    act(() => press(view, "Enter"));
    expect(view.state.doc.firstChild?.type.name).toBe("callout");
    expect(view.state.doc.textContent).toBe("");
  });

  it("AC-026-01 searches page mentions after the committed IME text", async () => {
    const query = vi.fn(() => [{ pageId: "linked", label: "测试页" }]);
    const mounted = mountLyoEditor({
      docId: "f026-mention",
      onQueryPages: query,
    });
    await hydrate();
    const view = mounted.view();
    await act(async () => typeText(view, "@"));
    expect(query).toHaveBeenLastCalledWith("", undefined);
    act(() => {
      composition(view, "start");
      typeText(view, "ceshi");
    });
    expect(query).toHaveBeenCalledTimes(1);
    await act(async () => {
      view.dispatch(
        view.state.tr.insertText("测试", 2, view.state.selection.from),
      );
      composition(view, "end");
    });
    expect(query).toHaveBeenLastCalledWith("测试", undefined);
  });

  it.each([
    ["callout", { tone: "blue", icon: "📌" }, "[data-type=callout] p"],
    ["blockquote", {}, "blockquote p"],
    ["toggle", { open: true, summary: "标题" }, ".lyo-toggle__body p"],
    ["bullet_list", {}, "li p"],
  ])(
    "AC-026-02 keeps %s contents through two IME DOM updates",
    async (type, attrs, selector) => {
      const paragraph = { type: "paragraph" };
      const mounted = mountLyoEditor({
        docId: `f026-${type}`,
        initialSnapshot: {
          type: "doc",
          content: [
            {
              type,
              attrs,
              content:
                type === "bullet_list"
                  ? [{ type: "list_item", content: [paragraph] }]
                  : [paragraph],
            },
          ],
        },
      });
      await hydrate();
      const view = mounted.view();
      const body = view.dom.querySelector(selector);
      if (!body) throw new Error("container paragraph missing");
      act(() => {
        view.focus();
        select(view, view.posAtDOM(body, 0));
      });
      for (const value of ["你好", "你好世界"]) {
        await act(async () => {
          composition(view, "start");
          body.textContent = value;
          const text = body.firstChild;
          if (!text) throw new Error("composition text missing");
          view.dom.ownerDocument.getSelection()?.collapse(text, value.length);
          composition(view, "end");
        });
        expect(view.state.doc.firstChild?.type.name).toBe(type);
        expect(view.state.selection.$from.parent.type.name).toBe("paragraph");
        expect(view.state.doc.firstChild?.textContent).toBe(value);
      }
      expect(view.state.doc.firstChild?.attrs).toMatchObject(attrs);
      expect(view.dom.querySelector(selector)).toBe(body);
    },
  );

  it("AC-026-02 AC-027-01 repairs a flattened slash-inserted callout and renders only its body", async () => {
    const mounted = mountLyoEditor({ docId: "f026-flattened" });
    await hydrate();
    const view = mounted.view();
    act(() => {
      typeText(view, "/callout");
      press(view, "Enter");
    });
    const callout = view.dom.querySelector("[data-type=callout]");
    if (!callout) throw new Error("callout DOM missing");
    expect(callout.querySelector(".lyo-callout__icon")).toBeNull();
    expect(callout.textContent).toBe("");
    expect(view.state.doc.firstChild?.attrs.icon).toBeNull();
    await act(async () => {
      view.focus();
      composition(view, "start");
      const paragraph = view.dom.ownerDocument.createElement("p");
      const text = paragraph.appendChild(document.createTextNode("你好"));
      callout.replaceWith(paragraph);
      document.getSelection()?.collapse(text, text.length);
      composition(view, "end");
    });
    expect(view.state.doc.firstChild?.type.name).toBe("callout");
    expect(view.state.doc.firstChild?.firstChild?.textContent).toBe("你好");
    expect(view.state.selection.$from.parentOffset).toBe(2);
    expect(view.dom.querySelector(".lyo-callout__icon")).toBeNull();
    expect(
      view.dom.querySelector("[data-type=callout] > .lyo-callout__body")
        ?.textContent,
    ).toBe("你好");
  });

  it("AC-026-03 AC-026-06 renders a common set of square swatches in each color panel", async () => {
    const mounted = mountLyoEditor({
      docId: "f026-colors",
      initialSnapshot: paragraphs("颜色").toJSON(),
    });
    await hydrate();
    const view = mounted.view();
    const button = (label: string) =>
      mounted.host.querySelector<HTMLButtonElement>(
        `button[aria-label="${label}"]`,
      );
    const assertColors = (selector: string, count: number) => {
      const swatches = Array.from(
        mounted.host.querySelectorAll(`${selector} .lyo-color-swatch`),
      );
      expect(swatches).toHaveLength(count);
      expect(
        swatches.every(
          (swatch) =>
            swatch.textContent === "A" &&
            swatch.getAttribute("data-tooltip") ===
              swatch.getAttribute("aria-label") &&
            swatch.hasAttribute("data-tooltip"),
        ),
      ).toBe(true);
    };
    act(() => button("块操作")?.click());
    act(() =>
      mounted.host
        .querySelector<HTMLButtonElement>("[data-submenu=color]")
        ?.click(),
    );
    assertColors(".lyo-editor__block-colors", 16);
    act(() => {
      mounted.host
        .querySelector(".lyo-editor__block-menu")
        ?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      mounted.host
        .querySelector(".lyo-editor__block-menu")
        ?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      select(view, 1, 3);
    });
    act(() => button("文字颜色")?.click());
    assertColors(".lyo-pill .lyo-color-popover", 8);
    act(() => button("背景颜色")?.click());
    assertColors(".lyo-pill .lyo-color-popover", 8);
    act(() => {
      select(view, 3);
      typeText(view, " /table");
      press(view, "Enter");
      button("单元格背景色")?.blur();
    });
    act(() => button("单元格背景色")?.click());
    assertColors(".lyo-table-bar .lyo-color-popover", 8);
    const css = readFileSync(resolve("packages/editor/src/editor.css"), "utf8");
    expect(css).not.toMatch(/\.lyo-swatch|\.lyo-editor__block-swatch/);
    expect(css).toContain(
      "grid-template-columns: repeat(8, var(--lyo-size-control))",
    );
    expect(css).toMatch(
      /\.lyo-color-popover[^\n]*\{[^}]*inline-size: max-content;[^}]*overflow: visible;/,
    );
  });

  it("AC-026-04 places the table palette above the toolbar or away from selected cells", () => {
    const box = (
      left: number,
      top: number,
      width: number,
      height: number,
    ): Rect => ({
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
    });
    const floating = { width: 276, height: 52 };
    const boundary = box(0, 0, 900, 500);
    const toolbar = new DOMRect(100, 140, 336, 36);
    const table = box(100, 182, 630, 250);
    const above = tableColorPanelPosition(toolbar, floating, boundary, table);
    expect(above.placement).toBe("top-start");
    expect(above.top).toBe(toolbar.top - floating.height - 6);
    expect(above.top + floating.height).toBeLessThanOrEqual(toolbar.top);
    expect(above.top + floating.height).toBeLessThanOrEqual(table.top);
    expect(above.left + floating.width).toBe(toolbar.right);

    const nearTop = box(100, 20, 336, 36);
    const cells = box(100, 62, 260, 100);
    const below = tableColorPanelPosition(nearTop, floating, boundary, cells);
    expect(below.placement).toBe("bottom-start");
    expect(below.top).toBeGreaterThanOrEqual(nearTop.bottom);
    expect(below.left).toBeGreaterThanOrEqual(cells.right);

    const flippedToolbar = box(100, 165, 336, 36);
    const afterTable = tableColorPanelPosition(
      flippedToolbar,
      floating,
      boundary,
      cells,
    );
    expect(afterTable.placement).toBe("bottom-start");
    expect(afterTable.top).toBeGreaterThan(flippedToolbar.bottom);
  });

  it("AC-026-05 labels the table actions and supports hover, Escape and choosing a color", async () => {
    const mounted = mountLyoEditor({ docId: "f026-table" });
    await hydrate();
    const view = mounted.view();
    act(() => {
      typeText(view, "/table");
      press(view, "Enter");
    });
    const tablebar = mounted.host.querySelector(".lyo-table-bar");
    const buttons = [...(tablebar?.querySelectorAll("button") ?? [])];
    expect(buttons).toHaveLength(11);
    for (const button of buttons) {
      expect(button.dataset.tooltip).toBeTruthy();
      expect(button.getAttribute("aria-label")).toBe(button.dataset.tooltip);
    }
    const button = buttons.find(
      (candidate) => candidate.dataset.tooltip === "单元格背景色",
    );
    if (!button) throw new Error("cell color button missing");
    expect(button.querySelector("path")?.getAttribute("d")).toBe(
      iconPaths["paint-bucket"],
    );
    expect(button.dataset.color).toBe("default");
    const panel = () => tablebar?.querySelector(".lyo-color-popover");
    const over = (target: Element) =>
      target.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    const out = (target: Element) =>
      target.dispatchEvent(new MouseEvent("pointerout", { bubbles: true }));
    vi.useFakeTimers();
    try {
      act(() => {
        over(button);
        vi.advanceTimersByTime(149);
      });
      expect(panel()).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      const openPanel = panel();
      expect(openPanel).toBeTruthy();
      if (!openPanel) throw new Error("cell color panel missing");
      act(() => {
        out(button);
        over(openPanel);
        vi.advanceTimersByTime(200);
      });
      expect(panel()).toBe(openPanel);
      act(() => {
        out(openPanel);
        vi.advanceTimersByTime(200);
      });
      expect(panel()).toBeNull();
      act(() => button.click());
      expect(panel()).toBeTruthy();
      act(() => press(view, "Escape"));
      expect(panel()).toBeNull();
      act(() => button.click());
      act(() =>
        panel()
          ?.querySelector<HTMLButtonElement>('[data-color="blue"]')
          ?.click(),
      );
      expect(panel()).toBeNull();
      expect(button.dataset.color).toBe("blue");
      expect(view.state.selection.$from.node(-1).attrs.background).toBe("blue");
      const cells = tablebar?.parentElement?.querySelectorAll("th");
      if (!cells?.[0] || !cells[1]) throw new Error("header cells missing");
      act(() => {
        const first = view.posAtDOM(cells[0], 0) - 1;
        const second = view.posAtDOM(cells[1], 0) - 1;
        view.dispatch(
          view.state.tr.setSelection(
            CellSelection.create(view.state.doc, first, second),
          ),
        );
      });
      expect(button.dataset.color).toBe("mixed");
      act(() => button.click());
      expect(panel()?.querySelector('[aria-checked="true"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

// AC-027-03 runs these regressions through just verify and both AC checks.
describe("F-027 callout presentation", () => {
  it("AC-027-01 renders legacy callout text and preserves its icon attribute", async () => {
    const mounted = mountLyoEditor({
      docId: "f027-legacy-icon",
      initialSnapshot: {
        type: "doc",
        content: [
          {
            type: "callout",
            attrs: { tone: "blue", icon: "📌" },
            content: paragraphs("旧正文").toJSON().content,
          },
        ],
      },
    });
    await hydrate();
    const view = mounted.view();
    const callout = view.dom.querySelector("[data-type=callout]");
    expect(callout?.getAttribute("data-tone")).toBe("blue");
    expect(callout?.textContent).toBe("旧正文");
    expect(view.dom.querySelector(".lyo-callout__icon")).toBeNull();
    expect(view.state.doc.firstChild?.attrs.icon).toBe("📌");

    const html = document.createElement("div");
    html.append(
      DOMSerializer.fromSchema(editorSchema).serializeFragment(
        view.state.doc.content,
      ),
    );
    expect(html.textContent).toBe("旧正文");
    expect(html.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe(
      "📌",
    );
    const imported = DOMParser.fromSchema(editorSchema).parse(html);
    expect(imported.firstChild?.attrs).toMatchObject({
      tone: "blue",
      icon: "📌",
    });
    expect(imported.textContent).toBe("旧正文");
  });

  it("AC-027-01 AC-027-02 uses symmetric token padding and renders no CSS icon", () => {
    const css = readFileSync(resolve("packages/editor/src/editor.css"), "utf8");
    expect(css).toMatch(
      /\[data-type="callout"\]\s*\{[^}]*padding:\s*var\(--lyo-space-3\) var\(--lyo-space-4\);/,
    );
    expect(css).not.toMatch(
      /\.lyo-callout__icon|\[data-icon\b|callout[^{]*::?(?:before|after)/,
    );
  });
});

describe("F-028 code blocks and cross-block selections", () => {
  function clipboardEvent(
    view: EditorView,
    type: "cut" | "copy" | "paste",
    data = new Map<string, string>(),
  ) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        getData: (format: string) => data.get(format) ?? "",
        setData: (format: string, value: string) => data.set(format, value),
        clearData: () => data.clear(),
      },
    });
    act(() => view.dom.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    return data;
  }

  it("AC-028-01 parses external code as literal text with attributes", async () => {
    const mounted = mountLyoEditor({ docId: "paste-code" });
    await hydrate();
    const view = mounted.view();
    clipboardEvent(
      view,
      "paste",
      new Map([
        [
          "text/html",
          '<pre data-language="text" data-wrap="true"><code><strong>  a</strong><br>b\n</code></pre>',
        ],
      ]),
    );
    const code = view.state.doc.firstChild;
    expect(code?.textContent).toBe("  a\nb\n");
    expect(code?.attrs).toMatchObject({ language: "text", wrap: true });
    expect(code?.firstChild?.marks).toEqual([]);
    expect(
      mounted.host.querySelector("pre > code :is(strong, code)"),
    ).toBeNull();
    expect(view.state.selection.$from.parent).toBe(code);
    expect(view.state.selection.$from.parentOffset).toBe(6);
    act(() => press(view, "Enter"));
    expect(view.state.doc.firstChild?.textContent).toBe("  a\nb\n\n");
  });

  it("AC-028-01 projects legacy Loro code marks as plain text without saving during hydration", async () => {
    const legacy = createLoroSession();
    const text = "  legacy\n代码\n";
    const state = EditorState.create({
      doc: editorSchema.nodeFromJSON(
        editorSnapshot({
          ...codeSnapshot(text, "text"),
          content: [
            { type: "text", text, marks: [{ type: "code" }, { type: "bold" }] },
          ],
        }),
      ),
    });
    updateLoroToPmState(legacy.doc, new Map(), state);
    const onLocalUpdate = vi.fn();
    const mounted = mountLyoEditor({
      docId: "legacy-code",
      initialSnapshot: legacy.doc.export({ mode: "snapshot" }),
      onLocalUpdate,
    });
    await hydrate();
    const view = mounted.view();
    expect(view.state.doc.firstChild?.textContent).toBe(text);
    expect(view.state.doc.firstChild?.firstChild?.marks).toEqual([]);
    expect(
      mounted.host.querySelector("pre > code :is(strong, code)"),
    ).toBeNull();
    expect(onLocalUpdate).not.toHaveBeenCalled();
    act(() => {
      select(view, 2);
      press(view, "Enter");
      press(view, "z", { metaKey: true });
    });
    await hydrate();
    expect(view.state.doc.firstChild?.textContent).toBe(text);
    expect(view.state.doc.firstChild?.firstChild?.marks).toEqual([]);
  });

  it.each(["Backspace", "Delete"])(
    "AC-028-02 removes a cross-block selection with %s and supports one undo",
    async (key) => {
      const mounted = mountLyoEditor({
        docId: "delete-across-blocks",
        initialSnapshot: editorSnapshot(
          codeSnapshot("left\nright", "text"),
          { type: "image", attrs: { src: "" } },
          paragraphs("ending").firstChild?.toJSON(),
        ),
      });
      await hydrate();
      const view = mounted.view();
      const original = view.state.doc;
      act(() => {
        select(view, 5, original.content.size - 1);
        expect(press(view, key).defaultPrevented).toBe(true);
      });
      expect(view.state.doc.childCount).toBe(1);
      expect(view.state.doc.firstChild?.textContent).toBe("left");
      act(() => press(view, "z", { metaKey: true }));
      await hydrate();
      expect(view.state.doc.eq(original)).toBe(true);
    },
  );

  it("AC-028-02 replaces a cross-block range through beforeinput", async () => {
    const mounted = mountLyoEditor({
      docId: "type-across-blocks",
      initialSnapshot: editorSnapshot(
        codeSnapshot("left\nright", "text"),
        { type: "image", attrs: { src: "" } },
        paragraphs("ending").firstChild?.toJSON(),
      ),
    });
    await hydrate();
    const view = mounted.view();
    const original = view.state.doc;
    act(() => {
      select(view, 5, original.content.size - 1);
      const event = new InputEvent("beforeinput", {
        inputType: "insertText",
        data: "中",
        bubbles: true,
        cancelable: true,
      });
      view.dom.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    });
    expect(view.state.doc.childCount).toBe(1);
    expect(view.state.doc.firstChild?.textContent).toBe("left中");
  });

  it("AC-028-03 cuts complete blocks without a blank and pastes in order at the cursor", async () => {
    const mounted = mountLyoEditor({
      docId: "cut-and-paste",
      initialSnapshot: editorSnapshot(
        paragraphs("first").firstChild?.toJSON(),
        {
          ...codeSnapshot("line\n  next\n", "text"),
          attrs: { language: "text", wrap: true },
        },
        paragraphs("last").firstChild?.toJSON(),
        paragraphs("destination").firstChild?.toJSON(),
      ),
    });
    await hydrate();
    const view = mounted.view();
    const original = view.state.doc;
    const cutEnd = original.content.size - original.child(3).nodeSize - 1;
    act(() => select(view, 1, cutEnd));
    const data = clipboardEvent(view, "cut");
    expect(data.get("text/html")).toContain("data-pm-slice");
    expect(data.get("text/plain")).toBe("first\n\nline\n  next\n\n\nlast");
    expect(view.state.doc.childCount).toBe(1);
    expect(view.state.doc.textContent).toBe("destination");
    act(() => select(view, 5));
    clipboardEvent(view, "paste", data);
    const doc = view.state.doc;
    expect(doc.children.map((node) => node.textContent)).toEqual([
      "dest",
      "first",
      "line\n  next\n",
      "last",
      "ination",
    ]);
    expect(doc.child(2).attrs).toEqual(original.child(1).attrs);
    expect(doc.child(2).firstChild?.marks).toEqual([]);
    expect(view.state.selection.$from.parent).toBe(doc.child(3));
    expect(view.state.selection.$from.parentOffset).toBe(4);
  });

  it("AC-028-03 keeps a copied code selection as a block outside code and as text inside code", async () => {
    const mounted = mountLyoEditor({
      docId: "copy-code-selection",
      initialSnapshot: editorSnapshot(
        {
          ...codeSnapshot("source\n"),
          attrs: { language: "text", wrap: true },
        },
        paragraphs("beforeafter").firstChild?.toJSON(),
      ),
    });
    await hydrate();
    const view = mounted.view();
    const source = view.state.doc.child(0);
    act(() => select(view, 1, source.nodeSize - 1));
    const data = clipboardEvent(view, "copy");
    expect(data.get("text/html")).toContain("data-pm-slice");
    act(() => select(view, source.nodeSize + 7));
    clipboardEvent(view, "paste", data);
    const { doc, selection } = view.state;
    expect(
      doc.children.map((node) => [node.type.name, node.textContent]),
    ).toEqual([
      ["code_block", "source\n"],
      ["paragraph", "before"],
      ["code_block", "source\n"],
      ["paragraph", "after"],
    ]);
    expect(doc.child(2).eq(source)).toBe(true);
    expect(selection.$from.parent).toBe(doc.child(2));
    expect(selection.$from.parentOffset).toBe(source.content.size);
    clipboardEvent(
      view,
      "paste",
      new Map([
        ["text/html", "<p>one</p><p>two</p>"],
        ["text/plain", "one\n\ntwo"],
      ]),
    );
    expect(view.state.doc.childCount).toBe(4);
    expect(view.state.doc.child(2).textContent).toBe("source\none\n\ntwo");
  });

  // AC-028-05 runs this suite and the full repository gate.
  it("AC-028-04 limits the text formatting toolbar to a single textblock and copies only document content", async () => {
    const mounted = mountLyoEditor({
      docId: "cross-block-toolbar",
      initialSnapshot: editorSnapshot(
        paragraphs("first").firstChild?.toJSON(),
        codeSnapshot("example", "text"),
        { type: "image", attrs: { src: "" } },
        paragraphs("last").firstChild?.toJSON(),
      ),
    });
    await hydrate();
    const view = mounted.view();
    act(() => select(view, 1, 4));
    expect(
      mounted.host.querySelector('[aria-label="文本格式"]'),
    ).not.toBeNull();
    act(() => select(view, 1, view.state.doc.content.size - 1));
    expect(mounted.host.querySelector('[aria-label="文本格式"]')).toBeNull();
    const plain = clipboardEvent(view, "copy").get("text/plain");
    expect(plain).toContain("example");
    expect(plain).not.toMatch(/添加图片|上传本地图片|自动换行|复制/);
  });
});

describe("F-030 code block IME recovery", () => {
  it("AC-030-01 AC-030-02 AC-030-04 keeps the code contentDOM block-level", () => {
    const css = readFileSync(resolve("packages/editor/src/editor.css"), "utf8");
    expect(css).toMatch(/\.lyo-code pre > code\s*\{[^}]*display:\s*block;/);
  });

  // AC-030-05 is verified by the repository gates and the spec evidence.
  it("AC-030-03 restores detached text and its caret, writes Loro, and supports undo", async () => {
    const onLocalUpdate = vi.fn();
    const mounted = mountLyoEditor({
      docId: "code-ime-detached",
      initialSnapshot: editorSnapshot(codeSnapshot("a'sd")),
      onLocalUpdate,
    });
    await hydrate();
    const view = mounted.view();
    const pre = requiredElement(mounted.host, ".lyo-code pre");
    const oldText = requiredElement(pre, "code").firstChild;
    const stray = document.createTextNode("asd");
    act(() => {
      view.focus();
      if (oldText) oldText.textContent = "";
      pre.replaceChildren(stray);
      document.getSelection()?.collapse(stray, 1);
    });
    await hydrate();

    const code = requiredElement(mounted.host, ".lyo-code pre > code");
    expect(code.parentNode?.childNodes).toHaveLength(1);
    expect(code.textContent).toBe("asd");
    expect(view.state.doc.firstChild?.textContent).toBe("asd");
    expect(view.state.selection.$from.parentOffset).toBe(1);
    expect(onLocalUpdate).toHaveBeenCalledTimes(1);

    act(() => press(view, "z", { ctrlKey: true }));
    await hydrate();
    expect(view.state.doc.firstChild?.textContent).toBe("a'sd");
    expect(requiredElement(mounted.host, "pre > code").textContent).toBe(
      "a'sd",
    );

    act(() => {
      select(view, 5);
      press(view, "Enter");
      typeText(view, "x");
    });
    expect(view.state.doc.firstChild?.textContent).toBe("a'sd\nx");
    expect(requiredElement(mounted.host, "pre > code").textContent).toBe(
      "a'sd\nx",
    );
  });

  it("AC-030-03 waits for compositionend and preserves line breaks around stray nodes", async () => {
    const onLocalUpdate = vi.fn();
    const mounted = mountLyoEditor({
      docId: "code-ime-composition",
      initialSnapshot: editorSnapshot(codeSnapshot("old\n")),
      onLocalUpdate,
    });
    await hydrate();
    const view = mounted.view();
    const pre = requiredElement(mounted.host, ".lyo-code pre");
    const code = requiredElement(pre, "code");
    const stray = document.createElement("span");
    const markedText = document.createTextNode("a'sd");
    const button = document.createElement("span");
    button.setAttribute("contenteditable", "false");
    button.textContent = "复制";
    act(() => {
      select(view, 5);
      view.dom.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true }),
      );
      pre.append(stray, button);
      stray.append(markedText, document.createElement("br"));
    });
    await hydrate();

    expect(view.composing).toBe(true);
    expect(pre.firstChild).toBe(code);
    expect(pre.children).toHaveLength(3);
    expect(view.state.doc.firstChild?.textContent).toBe("old\n");
    expect(onLocalUpdate).not.toHaveBeenCalled();

    act(() => {
      markedText.data = "asd";
      stray.append("尾");
      view.dom.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true }),
      );
    });
    await hydrate();
    expect(view.composing).toBe(false);
    expect(view.state.doc.firstChild?.textContent).toBe("old\nasd\n尾");
    expect(view.state.selection.$from.parentOffset).toBe(9);
    expect(requiredElement(mounted.host, "pre").childNodes).toHaveLength(1);
    expect(requiredElement(mounted.host, "pre > code").textContent).toBe(
      "old\nasd\n尾",
    );
    expect(onLocalUpdate).toHaveBeenCalledTimes(1);
    await hydrate();
    expect(onLocalUpdate).toHaveBeenCalledTimes(1);
  });

  it("AC-030-03 repairs identical text without dispatching and ignores header changes", async () => {
    const mounted = mountLyoEditor({
      docId: "code-ime-unchanged",
      initialSnapshot: editorSnapshot(codeSnapshot("same")),
    });
    await hydrate();
    const view = mounted.view();
    const dispatch = vi.spyOn(view, "dispatch");
    const pre = requiredElement(mounted.host, ".lyo-code pre");
    const head = requiredElement(mounted.host, ".lyo-code__head");
    head.append("头部");
    await hydrate();
    expect(head.textContent).toContain("头部");
    expect(dispatch).not.toHaveBeenCalled();

    const code = requiredElement(pre, "code");
    act(() => {
      pre.replaceChildren(document.createTextNode("same"));
      code.replaceChildren();
    });
    await hydrate();

    expect(pre.childNodes).toHaveLength(1);
    expect(pre.firstChild).toBe(code);
    expect(code.textContent).toBe("same");
    expect(dispatch).not.toHaveBeenCalled();

    act(() => {
      view.focus();
      select(view, 4);
      const range = view.domAtPos(4);
      expect(code.contains(range.node)).toBe(true);
      expect(view.posAtDOM(range.node, range.offset)).toBe(4);
      typeText(view, "!");
    });
    expect(view.state.doc.firstChild?.textContent).toBe("sam!e");
    expect(code.textContent).toBe("sam!e");
  });
});

describe("F-036 list interaction correctness", () => {
  beforeEach(() => {
    vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue({
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
    });
  });
  const {
    doc,
    paragraph,
    bullet_list,
    ordered_list,
    task_list,
    list_item,
    task_item,
    code_block,
    table,
    table_row,
    table_cell,
    table_header,
    blockquote,
    callout,
    toggle,
  } = editorSchema.nodes;
  const p = (text: string) =>
    paragraph.create(null, text ? editorSchema.text(text) : null);
  const li = (text: string, ...children: ProseMirrorNode[]) =>
    list_item.create(null, [p(text), ...children]);
  const task = (text: string, ...children: ProseMirrorNode[]) =>
    task_item.create({ checked: true }, [p(text), ...children]);
  const selectText = (view: EditorView, text: string, offset = text.length) => {
    let pos = -1;
    view.state.doc.descendants((node, start) => {
      if (node.isTextblock && node.textContent === text)
        pos = start + 1 + offset;
    });
    expect(pos, text).toBeGreaterThan(-1);
    select(view, pos);
  };

  it.each([
    ["paragraph", p("plain"), "plain"],
    [
      "list first item",
      bullet_list.create(null, [li("first"), li("other")]),
      "first",
    ],
    [
      "second level",
      ordered_list.create({ order: 7 }, [
        li("parent", bullet_list.create(null, [li("second")])),
      ]),
      "second",
    ],
    [
      "third level",
      bullet_list.create(null, [
        li(
          "parent",
          task_list.create(null, [
            task("second", ordered_list.create(null, [li("third")])),
          ]),
        ),
      ]),
      "third",
    ],
    ["code block", code_block.create(null, editorSchema.text("code")), "code"],
    [
      "table cell",
      table.create(
        null,
        table_row.create(null, table_cell.create(null, p("cell"))),
      ),
      "cell",
    ],
    [
      "table header",
      table.create(
        null,
        table_row.create(null, table_header.create(null, p("header"))),
      ),
      "header",
    ],
    ["blockquote", blockquote.create(null, p("quote")), "quote"],
    ["callout", callout.create(null, p("callout")), "callout"],
    ["toggle body", toggle.create({ open: true }, p("toggle")), "toggle"],
  ] as const)(
    "AC-036-01 captures Tab and Shift-Tab in a %s",
    (_label, block, content) => {
      const view = mountView(doc.create(null, block));
      view.focus();
      selectText(view, content, 1);
      const before = view.state;
      expect(press(view, "Tab", { keyCode: 9 }).defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(view.dom);
      if (block.type === code_block) {
        expect(view.state.doc.textContent).toBe("  code");
      } else {
        expect(view.state).toBe(before);
      }
      expect(
        press(view, "Tab", { shiftKey: true, keyCode: 9 }).defaultPrevented,
      ).toBe(true);
      expect(document.activeElement).toBe(view.dom);
      expect(view.state.doc.textContent).toBe(before.doc.textContent);
      view.state.doc.check();
    },
  );

  it("AC-036-01 keeps the toggle summary focused for both Tab directions", async () => {
    const mounted = mountLyoEditor({
      docId: "f036-toggle",
      initialSnapshot: doc
        .create(null, toggle.create({ open: true, summary: "标题" }, p("body")))
        .toJSON(),
    });
    await hydrate();
    const view = mounted.view();
    const summary = view.dom.querySelector<HTMLInputElement>(
      ".lyo-toggle__summary",
    );
    if (!summary) throw new Error("Missing toggle summary");
    act(() => summary.focus());
    for (const shiftKey of [false, true]) {
      const event = new KeyboardEvent("keydown", {
        key: "Tab",
        keyCode: 9,
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      expect(summary.dispatchEvent(event)).toBe(false);
      expect(document.activeElement).toBe(summary);
      expect(summary.value).toBe("标题");
    }
  });

  it("AC-036-02 lifts mixed lists one level per keypress and preserves the ordered fragments", () => {
    const inner = ordered_list.create({ order: 7 }, [
      li("first"),
      li("move"),
      li("last"),
    ]);
    const wrapper = callout.create({ tone: "blue" }, [p("inside"), inner]);
    const outer = ordered_list.create({ order: 15 }, [
      li(
        "outside",
        task_list.create(null, [task("parent", wrapper), task("next task")]),
      ),
      li("next ordered"),
    ]);
    const view = mountView(doc.create(null, outer));
    selectText(view, "move", 2);
    const outdent = () => {
      expect(
        press(view, "Tab", { shiftKey: true, keyCode: 9 }).defaultPrevented,
      ).toBe(true);
      view.state.doc.check();
      expect(view.state.selection.$from.parent.textContent).toBe("move");
      expect(view.state.selection.$from.parentOffset).toBe(2);
    };
    outdent();
    const tasks = view.state.doc.child(0).child(0).child(1);
    expect(tasks.childCount).toBe(3);
    expect(tasks.child(0).attrs.checked).toBe(true);
    expect(tasks.child(0).child(1).attrs.tone).toBe("blue");
    expect(tasks.child(0).child(1).child(1).attrs.order).toBe(7);
    expect(tasks.child(1).attrs.checked).toBe(false);
    expect(tasks.child(1).child(1).attrs.order).toBe(9);
    expect(tasks.child(2).textContent).toBe("next task");
    outdent();
    expect(view.state.doc.child(0).child(1).type).toBe(list_item);
    outdent();
    expect(view.state.doc.child(0).attrs.order).toBe(15);
    expect(view.state.doc.child(1).type).toBe(paragraph);
    expect(view.state.doc.child(2).attrs.order).toBe(9);
    expect(view.state.doc.lastChild?.attrs.order).toBe(17);
    expect(view.state.doc.textContent).toBe(
      "outsideparentinsidefirstmovelastnext tasknext ordered",
    );
  });

  it.each([blockquote, callout, toggle])(
    "AC-036-02 outdents a list directly inside $name",
    (wrapper) => {
      const block = wrapper.create(
        { open: true, tone: "blue" },
        ordered_list.create({ order: 8 }, [
          li("left"),
          li("move"),
          li("right"),
        ]),
      );
      const view = mountView(doc.create(null, block));
      selectText(view, "move");
      press(view, "Tab", { shiftKey: true, keyCode: 9 });
      view.state.doc.check();
      const result = view.state.doc.child(0);
      expect(result.type).toBe(wrapper);
      expect(result.attrs).toEqual(block.attrs);
      expect(result.child(0).attrs.order).toBe(8);
      expect(result.child(1).type).toBe(paragraph);
      expect(result.child(1).textContent).toBe("move");
      expect(result.child(2).attrs.order).toBe(10);
    },
  );

  it("AC-036-02 indents the actual sibling when identical ProseMirror nodes are reused", () => {
    const entry = li("same");
    const view = mountView(
      doc.create(null, bullet_list.create(null, [entry, entry])),
    );
    selectText(view, "same", 2);
    expect(press(view, "Tab", { keyCode: 9 }).defaultPrevented).toBe(true);
    expect(view.state.doc.child(0).childCount).toBe(1);
    expect(view.state.doc.child(0).child(0).child(1).child(0)).toBe(entry);
    expect(view.state.selection.$from.parentOffset).toBe(2);
  });

  it("AC-036-02 turns an outdented heading item into a paragraph and keeps its text marks", () => {
    const bold = editorSchema.marks.bold.create();
    const heading = editorSchema.nodes.heading.create(
      { level: 2 },
      editorSchema.text("item", [bold]),
    );
    const view = mountView(
      doc.create(
        null,
        bullet_list.create(
          null,
          list_item.create(null, [heading, p("other paragraph")]),
        ),
      ),
    );
    selectText(view, "item", 2);
    expect(
      press(view, "Tab", { shiftKey: true, keyCode: 9 }).defaultPrevented,
    ).toBe(true);
    view.state.doc.check();
    expect(view.state.doc.child(0).type).toBe(paragraph);
    expect(view.state.doc.child(0).firstChild?.marks).toEqual([bold]);
    expect(view.state.doc.child(1).textContent).toBe("other paragraph");
    expect(view.state.selection.$from.parentOffset).toBe(2);
  });

  it.each([ordered_list, task_list])(
    "AC-036-03 converts list items and hoists slash blocks from $name",
    (source) => {
      for (const command of [
        "bullet_list",
        "ordered_list",
        "task_list",
        "paragraph",
        "heading",
        "code_block",
        "blockquote",
        "callout",
        "toggle",
        "table",
        "diagram",
        "math_block",
        "image",
        "file_attachment",
        "horizontal_rule",
      ]) {
        const asItem = source === task_list ? task : li;
        const list = source.create({ order: 7 }, [
          asItem("left"),
          asItem("/"),
          asItem("right"),
        ]);
        const view = mountView(doc.create(null, list));
        selectText(view, "/");
        expect(
          executeSlashCommand(view.state, (tr) => view.dispatch(tr), command),
          command,
        ).toBe(true);
        const result = view.state.doc;
        result.check();
        expect(result.textContent, command).toBe("leftright");
        let nestedLists = 0;
        result.descendants((node, _pos, parent) => {
          if (
            [list_item, task_item].includes(parent?.type) &&
            [bullet_list, ordered_list, task_list].includes(node.type)
          )
            nestedLists++;
        });
        expect(nestedLists, command).toBe(0);
        const target =
          source.name === command ? result.child(0) : result.child(1);
        expect(target.type.name, command).toBe(command);
        if (source === ordered_list && command !== source.name) {
          expect(result.child(0).attrs.order).toBe(7);
          expect(result.lastChild?.attrs.order).toBe(9);
        }
        expect(view.state.selection.$from.parent.isTextblock, command).toBe(
          true,
        );
        expect(view.state.selection.$from.parent.textContent, command).toBe("");
        const expectedBlocks = target.isAtom
          ? 4
          : source.name === command
            ? 1
            : 3;
        expect(result.childCount, command).toBe(expectedBlocks);
      }
    },
  );

  it("AC-036-03 preserves surrounding text, existing children and nested wrapper content", () => {
    const branch = toggle.create({ open: true, summary: "标题" }, [
      p("before"),
      p("prefix /cmd suffix"),
      p("after"),
    ]);
    const tree = doc.create(
      null,
      bullet_list.create(
        null,
        li("parent", branch, bullet_list.create(null, li("existing child"))),
      ),
    );
    const converted = mountView(tree);
    selectText(converted, "prefix /cmd suffix", 11);
    expect(
      executeSlashCommand(
        converted.state,
        (tr) => converted.dispatch(tr),
        "task_list",
      ),
    ).toBe(true);
    expect(converted.state.doc.firstChild?.firstChild?.type).toBe(task_item);
    expect(converted.state.selection.$from.parent.textContent).toBe(
      "prefix  suffix",
    );
    expect(converted.state.selection.$from.parentOffset).toBe(7);
    const lifted = mountView(tree);
    selectText(lifted, "prefix /cmd suffix", 11);
    expect(
      executeSlashCommand(lifted.state, (tr) => lifted.dispatch(tr), "heading"),
    ).toBe(true);
    lifted.state.doc.check();
    const result = lifted.state.doc;
    expect(result.content.content.map((node) => node.type.name)).toEqual([
      "paragraph",
      "toggle",
      "heading",
      "toggle",
      "bullet_list",
    ]);
    expect(result.child(1).attrs.summary).toBe("标题");
    expect(result.child(1).textContent).toBe("beforeprefix  suffix");
    expect(result.child(3).attrs.summary).toBeNull();
    expect(result.child(3).textContent).toBe("after");
    expect(result.child(4).textContent).toBe("existing child");
    expect(lifted.state.selection.$from.parent.type.name).toBe("heading");
  });

  it.each(["blockquote", "callout", "toggle", "table_cell", "table_header"])(
    "AC-036-03 AC-036-05 inserts all container commands legally from %s",
    (name) => {
      const cell = name === "table_cell" || name === "table_header";
      for (const command of ["blockquote", "callout", "toggle", "table"]) {
        const wrapper = editorSchema.nodes[name].create(
          { open: true, tone: "blue" },
          p("/"),
        );
        const source = cell
          ? table.create(null, table_row.create(null, wrapper))
          : wrapper;
        const view = mountView(doc.create(null, source));
        selectText(view, "/");
        expect(
          executeSlashCommand(view.state, (tr) => view.dispatch(tr), command),
          command,
        ).toBe(true);
        view.state.doc.check();
        const old = view.state.doc.child(0);
        if (command === "table" && cell) {
          expect(old.child(0).child(0).firstChild?.type).toBe(paragraph);
          expect(view.state.doc.child(1).type).toBe(table);
        } else {
          const parent = cell ? old.child(0).child(0) : old;
          expect(parent.childCount).toBe(1);
          expect(parent.child(0).type.name).toBe(command);
        }
        expect(view.state.selection.$from.parent.type).toBe(paragraph);
      }
    },
  );

  it("AC-036-04 keeps the 20px text step, the token hairline, and the task gutter offset", () => {
    const styles = readFileSync(
      resolve("packages/editor/src/editor.css"),
      "utf8",
    );
    expect(styles).toContain(
      "border-inline-start: var(--lyo-space-px) solid var(--lyo-border-hairline)",
    );
    expect(styles).toContain(
      "margin-inline-start: calc(-1 * var(--lyo-list-guide-inset))",
    );
    expect(styles).toMatch(
      /var\(--lyo-size-list-indent\)\s*\+\s*var\(--lyo-list-guide-inset\)\s*-\s*var\(--lyo-space-px\)/,
    );
    expect(styles).toMatch(
      /var\(--lyo-space-task-gap\)\s*\+\s*var\(--lyo-size-task-checkbox\)\s*\/\s*2/,
    );
    expect(styles).toMatch(
      /:is\(ul:not\(\[data-type="task-list"\]\), ol\)\s*\{\s*margin-block: 0;/,
    );
    expect(styles).toContain("display: flow-root");
  });

  it("AC-036-05 uses native prose navigation, keeps idle Escape available, and handles code edges", () => {
    const view = mountView(
      doc.create(null, [
        p("before"),
        code_block.create(null, editorSchema.text("first\nlast")),
        p("after"),
      ]),
    );
    selectText(view, "before", 0);
    expect(press(view, "Escape").defaultPrevented).toBe(false);
    for (const key of ["ArrowUp", "ArrowDown", "Home", "End"])
      expect(press(view, key).defaultPrevented).toBe(false);
    selectText(view, "first\nlast", 2);
    expect(press(view, "Home").defaultPrevented).toBe(true);
    expect(view.state.selection.$from.parentOffset).toBe(0);
    expect(press(view, "End").defaultPrevented).toBe(true);
    expect(view.state.selection.$from.parentOffset).toBe(5);
    expect(press(view, "ArrowUp").defaultPrevented).toBe(true);
    expect(view.state.selection.$from.parent.textContent).toBe("before");
    selectText(view, "first\nlast", 7);
    expect(press(view, "ArrowDown").defaultPrevented).toBe(true);
    expect(view.state.selection.$from.parent.textContent).toBe("after");
  });
});

describe("F-039 editor polish and typing cost", () => {
  const { doc, paragraph, heading, code_block: code } = editorSchema.nodes;
  const css = () =>
    readFileSync(resolve("packages/editor/src/editor.css"), "utf8");

  it("AC-039-02 keeps table cells on the body type scale", () => {
    const cell = css().match(
      /\.lyo-editor \.ProseMirror :is\(td, th\) \{[^}]*\}/,
    )?.[0];
    expect(cell).toBeDefined();
    expect(cell).not.toContain("font-size");
    expect(cell).not.toContain("line-height");
  });

  it("AC-039-04 emits the outline only when the heading set changes", async () => {
    const initialSnapshot = doc
      .create(null, [
        heading.create({ level: 2 }, editorSchema.text("标题")),
        paragraph.create(null, editorSchema.text("正文")),
      ])
      .toJSON();
    const onOutlineChange = vi.fn();
    const mounted = mountLyoEditor({
      docId: "f039-outline",
      initialSnapshot,
      onOutlineChange,
    });
    await hydrate();
    const view = mounted.view();
    expect(onOutlineChange).toHaveBeenCalledTimes(1);
    act(() => {
      select(view, view.state.doc.content.size - 1);
      typeText(view, "补充");
    });
    expect(onOutlineChange).toHaveBeenCalledTimes(1);
    act(() => {
      press(view, "Enter");
      typeText(view, "## 新标题");
    });
    expect(onOutlineChange.mock.calls.length).toBeGreaterThan(1);
    expect(onOutlineChange).toHaveBeenLastCalledWith([
      expect.objectContaining({ level: 2, text: "标题" }),
      expect.objectContaining({ level: 2, text: "新标题" }),
    ]);
  });

  it("AC-039-04 cleans code block marks only inside the ranges a transform touched", () => {
    const strong = editorSchema.marks.bold.create();
    const tree = doc.create(null, [
      paragraph.create(null, editorSchema.text("正文")),
      code.create(null, [
        editorSchema.text("已标记", [strong]),
        editorSchema.text("未标记"),
      ]),
    ]);
    const marked = (node: ProseMirrorNode | null | undefined) =>
      node?.content.content.some((child) => child.marks.length) ?? false;

    const state = EditorState.create({ doc: tree, schema: editorSchema });
    const untouched = state.tr.insertText("补充", 1);
    stripCodeBlockMarks(untouched);
    expect(marked(untouched.doc.child(1))).toBe(true);

    const added = state.tr.addMark(4, 7, strong);
    stripCodeBlockMarks(added);
    expect(marked(added.doc.child(1))).toBe(false);
  });
});
