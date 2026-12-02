import type { EditorState, Transaction } from "prosemirror-state";
import {
  addColumnAfter as addColumnAfterCommand,
  addColumnBefore as addColumnBeforeCommand,
  addRowAfter as addRowAfterCommand,
  addRowBefore as addRowBeforeCommand,
  deleteColumn as deleteColumnCommand,
  deleteRow as deleteRowCommand,
  fixTables,
  mergeCells,
  setCellAttr,
  splitCell,
  toggleHeaderColumn as toggleHeaderColumnCommand,
  toggleHeaderRow as toggleHeaderRowCommand,
} from "prosemirror-tables";
import type { SemanticColor } from "../../doc-schema/src/generated/schema";
import { normalizeSemanticColor } from "./schema";

export type TableCommand = (
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
) => boolean;

export const semanticTableColors = [
  "default",
  "gray",
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
] as const satisfies readonly SemanticColor[];

export function insertTable(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
  rows = 3,
  cols = 3,
): boolean {
  const rowCount = Math.max(1, Math.floor(rows));
  const columnCount = Math.max(1, Math.floor(cols));
  const tableType = state.schema.nodes.table;
  const rowType = state.schema.nodes.table_row;
  const cellType = state.schema.nodes.table_cell;
  if (!tableType || !rowType || !cellType) return false;
  const tableRows = Array.from({ length: rowCount }, () =>
    rowType.create(
      null,
      Array.from(
        { length: columnCount },
        () => cellType.createAndFill() ?? cellType.create(null),
      ),
    ),
  );
  const table = tableType.create(null, tableRows);
  if (dispatch) dispatch(state.tr.replaceSelectionWith(table));
  return true;
}

export const mergeSelectedCells: TableCommand = mergeCells;
export const splitSelectedCell: TableCommand = splitCell;
export const addRowBefore: TableCommand = addRowBeforeCommand;
export const addRowAfter: TableCommand = addRowAfterCommand;
export const deleteRow: TableCommand = deleteRowCommand;
export const addColumnBefore: TableCommand = addColumnBeforeCommand;
export const addColumnAfter: TableCommand = addColumnAfterCommand;
export const deleteColumn: TableCommand = deleteColumnCommand;
export const toggleHeaderRow: TableCommand = toggleHeaderRowCommand;
export const toggleHeaderColumn: TableCommand = toggleHeaderColumnCommand;

export function setCellBackground(
  state: EditorState,
  dispatch: ((transaction: Transaction) => void) | undefined,
  color: SemanticColor,
): boolean {
  return setCellAttr("background", normalizeSemanticColor(color))(
    state,
    dispatch,
  );
}

export function normalizeTableState(state: EditorState): EditorState {
  let current = state;
  for (let round = 0; round < 2; round += 1) {
    const transaction = fixTables(current);
    if (!transaction?.docChanged) break;
    current = current.apply(transaction);
  }
  return current;
}
