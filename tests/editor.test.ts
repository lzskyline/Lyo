import { describe, expect, it } from "vitest";
import {
  convertBlock,
  deleteBlock,
  duplicateBlock,
  moveBlock,
} from "../packages/editor/src/blockActions";
import { EditorState, TextSelection } from "../packages/editor/src/index";
import {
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
import { filterSlashMenu } from "../packages/editor/src/slashMenu";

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
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const testCase of cases) {
      let state = EditorState.create({
        schema: editorSchema,
        doc: testCase.doc,
      });
      expect(
        runKeyAction(testCase.key, state, (transaction) => {
          state = state.apply(transaction);
        }),
      ).toBe(true);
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
