/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CellSelection,
  TableMap,
} from "../packages/editor/node_modules/prosemirror-tables";
import {
  normalizeClipboardHtml,
  normalizeClipboardPayload,
  normalizeClipboardTsv,
} from "../packages/editor/src/clipboardNormalizer";
import { EditorState } from "../packages/editor/src/index";
import { editorSchema } from "../packages/editor/src/schema";
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  deleteColumn,
  deleteRow,
  insertTable,
  mergeSelectedCells,
  normalizeTableState,
  setCellBackground,
  splitSelectedCell,
  toggleHeaderColumn,
  toggleHeaderRow,
} from "../packages/editor/src/tables";
import { perfBudget } from "./perf-budget";

function stateWithTable(rows = 3, cols = 3): EditorState {
  const state = EditorState.create({ schema: editorSchema });
  let next = state;
  insertTable(
    next,
    (tr) => {
      next = next.apply(tr);
    },
    rows,
    cols,
  );
  return next;
}

function dispatching(
  state: EditorState,
  command: typeof insertTable,
  ...args: unknown[]
) {
  let next = state;
  command(
    next,
    (tr) => {
      next = next.apply(tr);
    },
    ...(args as never[]),
  );
  return next;
}

describe("F-006 AC-006-01 tables", () => {
  it("supports table insertion and the complete command set", () => {
    let state = stateWithTable();
    const table = state.doc.firstChild;
    expect(table?.type.spec.tableRole).toBe("table");
    if (table) expect(() => TableMap.get(table)).not.toThrow();
    state = dispatching(state, addRowBefore);
    state = dispatching(state, addRowAfter);
    state = dispatching(state, addColumnBefore);
    state = dispatching(state, addColumnAfter);
    state = dispatching(state, deleteColumn);
    state = dispatching(state, deleteRow);
    state = dispatching(state, toggleHeaderRow);
    state = dispatching(state, toggleHeaderColumn);
    state = dispatching(state, setCellBackground, "yellow");
    expect(() => state.doc.check()).not.toThrow();
    if (state.doc.firstChild)
      expect(() => TableMap.get(state.doc.firstChild)).not.toThrow();
  });

  it("merges and splits a selected cell and converges malformed tables", () => {
    let state = stateWithTable(2, 2);
    state = state.apply(
      state.tr.setSelection(CellSelection.create(state.doc, 2, 6)),
    );
    expect(mergeSelectedCells(state, (tr) => (state = state.apply(tr)))).toBe(
      true,
    );
    expect(splitSelectedCell(state, (tr) => (state = state.apply(tr)))).toBe(
      true,
    );
    const malformed = editorSchema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "table_row",
              content: [
                {
                  type: "table_cell",
                  attrs: { rowspan: 4, colspan: 2 },
                  content: [{ type: "paragraph" }],
                },
              ],
            },
            {
              type: "table_row",
              content: [
                { type: "table_cell", content: [{ type: "paragraph" }] },
              ],
            },
          ],
        },
        { type: "paragraph" },
      ],
    });
    const normalized = normalizeTableState(
      EditorState.create({ schema: editorSchema, doc: malformed }),
    );
    expect(() => normalized.doc.check()).not.toThrow();
    if (normalized.doc.firstChild)
      expect(() => TableMap.get(normalized.doc.firstChild)).not.toThrow();
  });
});

describe("F-006 AC-006-02 clipboard", () => {
  const fixtureNames = [
    "excel-win",
    "excel-mac",
    "wps",
    "feishu-table",
    "feishu-doc",
    "wolai",
    "chrome-web",
    "wechat",
  ];

  it.each(fixtureNames)("cleans %s golden paste", (name) => {
    const html = readFileSync(
      resolve("tests/fixtures/paste", `${name}.html`),
      "utf8",
    );
    const result = normalizeClipboardHtml(html, editorSchema);
    expect(() => result.doc.check()).not.toThrow();
    result.doc.descendants((node) => {
      expect(JSON.stringify(node.attrs)).not.toMatch(
        /font|line-height|mso-|class/i,
      );
    });
    if (result.table) expect(() => TableMap.get(result.table)).not.toThrow();
  });

  it("preserves spans, maps semantic colors, and supports TSV fallback", () => {
    const result = normalizeClipboardPayload(
      {
        html: '<table><tr><td rowspan="2" style="background: #FFF2CC">A</td><td>B</td></tr><tr><td>C</td></tr></table>',
        text: "A\tB\nC\tD",
      },
      editorSchema,
    );
    expect(result.table?.firstChild?.firstChild?.attrs.rowspan).toBe(2);
    expect(result.table?.firstChild?.firstChild?.attrs.background).toBe(
      "yellow",
    );
    const tsv = normalizeClipboardTsv("A\tB\nC\tD", editorSchema);
    expect(tsv.table?.childCount).toBe(2);
    expect(() => tsv.doc.check()).not.toThrow();
  });

  it("cleans a 100-row Excel paste within the performance budget", () => {
    const budgetMs = perfBudget(50);
    const rows = Array.from(
      { length: 100 },
      (_, index) => `<tr><td class="xl65">${index}</td><td>value</td></tr>`,
    ).join("");
    const html = `<style>.xl65{background: #FFF2CC; color: #C00000; mso-number-format: General}</style><table>${rows}</table>`;
    let result: ReturnType<typeof normalizeClipboardHtml> | undefined;
    const elapsed = perfBudget(50, () => {
      const started = performance.now();
      result = normalizeClipboardHtml(html, editorSchema);
      return performance.now() - started;
    });
    expect(elapsed).toBeLessThan(budgetMs);
    if (!result) throw new Error("clipboard sampler did not produce a result");
    expect(() => result.doc.check()).not.toThrow();
  });
});

describe("F-006 AC-006-03 editor integration", () => {
  it("exports a clipboard normalizer and editor schema with table roles", async () => {
    const { createEditorSchema } = await import(
      "../packages/editor/src/schema"
    );
    const schema = createEditorSchema();
    expect(schema.nodes.table.spec.tableRole).toBe("table");
    expect(schema.nodes.table_row.spec.tableRole).toBe("row");
    expect(schema.nodes.table_header.spec.tableRole).toBe("header_cell");
    expect(schema.nodes.table_cell.spec.tableRole).toBe("cell");
  });
});
