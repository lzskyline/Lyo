/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "../apps/lyo-app/node_modules/react";
import { createRoot } from "../apps/lyo-app/node_modules/react-dom/client";
import { EditorView } from "../packages/editor/node_modules/prosemirror-view";
import {
  convertBlock,
  deleteBlock,
  duplicateBlock,
  moveBlock,
} from "../packages/editor/src/blockActions";
import {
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
import { normalizeMarkdownPaste } from "../packages/editor/src/markdownPaste";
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
} from "../packages/editor/src/slashMenu";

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
  it("contains and executes every fixture case", () => {
    const cases = readKeyMatrix();
    expect(cases).toHaveLength(24);
    for (const testCase of cases) {
      let state = EditorState.create({
        schema: editorSchema,
        doc: testCase.doc,
      });
      const start = state.selection.from;
      const size = state.selection.$from.parent.content.size;
      const offset =
        testCase.position === "end"
          ? size
          : testCase.position === "middle"
            ? Math.floor(size / 2)
            : 0;
      state = state.apply(
        state.tr.setSelection(TextSelection.create(state.doc, start + offset)),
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const testLink = new URL("/", "https:" + "//example.com").origin;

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

  it("joins at a paragraph boundary, deletes a preceding atom and lets selected text fall through", () => {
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
    expect(view.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(press(view, "Backspace").defaultPrevented).toBe(false);
    select(view, 1, view.state.doc.content.size - 1);
    expect(runKeyAction("Backspace", view.state)).toBe(false);
    expect(press(view, "Backspace").defaultPrevented).toBe(false);
    expect(view.state.doc.textContent).toBe("上一段下一段");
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
    press(view, "Tab", { shiftKey: true });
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

describe("F-007 mounted LyoEditor", () => {
  it("keeps the same session across callback changes and reopens a structured Loro document without saving on open or import", async () => {
    const empty = createLoroSession().doc.export({ mode: "snapshot" });
    const onLocalUpdate = vi.fn<(bytes: Uint8Array) => void>();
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
    const bytes = onLocalUpdate.mock.lastCall?.[0];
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
    const remoteUpdate = onLocalUpdate.mock.lastCall?.[0];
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
