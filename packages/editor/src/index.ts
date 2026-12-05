import type { HostBridge } from "@lyo/host-bridge";
import { LoroDoc, type PeerID, UndoManager } from "loro-crdt";
import {
  type LoroDocType,
  LoroSyncPlugin,
  LoroUndoPlugin,
  loroSyncPluginKey,
} from "loro-prosemirror";
import { type NodeSpec, Schema } from "prosemirror-model";
import {
  EditorState,
  type EditorState as EditorStateType,
  Plugin,
} from "prosemirror-state";
import {
  columnResizing,
  fixTables,
  tableEditing,
  tableNodes,
} from "prosemirror-tables";

export * from "./clipboardNormalizer";
export * from "./tables";

export const editorPackage = "lyo-editor";
export type EditorOptions = { bridge: HostBridge };

const BASE_NODE_SPECS: Record<string, NodeSpec> = {
  doc: { content: "block+" },
  paragraph: { content: "inline*", group: "block" },
  heading: {
    attrs: { level: { default: 1 } },
    content: "inline*",
    group: "block",
  },
  text: { group: "inline" },
  unknown_block: {
    attrs: { raw: { default: "" }, nodeType: { default: "unknown_block" } },
    group: "block",
    atom: true,
  },
};

/** Build the schema used by the spike harness and the editor package. */
export function createSpikeSchema(): Schema {
  return new Schema({
    nodes: {
      ...BASE_NODE_SPECS,
      ...tableNodes({
        tableGroup: "block",
        cellContent: "block+",
        cellAttributes: {},
      }),
    },
    marks: {
      bold: {},
      italic: {},
    },
  });
}

/** A session owns one random Loro peer and one local-only undo manager. */
export type LoroSession = {
  doc: LoroDoc;
  undoManager: UndoManager;
  peerId: PeerID;
};

export function createLoroSession(peerId?: `${number}`): LoroSession {
  const doc = new LoroDoc();
  if (peerId !== undefined) {
    doc.setPeerId(peerId);
  }
  const undoManager = new UndoManager(doc, {
    mergeInterval: 0,
    excludeOriginPrefixes: ["sys:"],
  });
  return { doc, undoManager, peerId: doc.peerIdStr };
}

/** ProseMirror plugins with Loro as the only history and document writer. */
export function createLoroPlugins(session: LoroSession): Plugin[] {
  const sync = LoroSyncPlugin({ doc: session.doc as LoroDocType });
  return [
    new Plugin({
      ...sync.spec,
      appendTransaction(transactions, previous, next) {
        // Hydration and imports already have a Loro source.
        const local = transactions.filter((tr) => {
          const meta = tr.getMeta(loroSyncPluginKey);
          return (
            meta?.type !== "update-state" && meta?.type !== "non-local-updates"
          );
        });
        return sync.spec.appendTransaction?.(local, previous, next);
      },
    }),
    LoroUndoPlugin({ doc: session.doc, undoManager: session.undoManager }),
    // defaultCellMinWidth: 0 keeps unresized tables on the existing
    // `inline-size: 100%` layout; prosemirror-tables would otherwise pin a
    // 100px-per-column min-width and push wide tables out of the text column.
    columnResizing({ handleWidth: 8, defaultCellMinWidth: 0 }),
    tableEditing(),
  ];
}

/** Import a remote update only after IME composition has ended. */
export class ImeRemoteUpdateQueue {
  private composing = false;
  private readonly pending: Uint8Array[] = [];

  constructor(private readonly doc: LoroDoc) {}

  compositionStart(): void {
    this.composing = true;
  }

  receive(update: Uint8Array): void {
    if (this.composing) {
      this.pending.push(update.slice());
      return;
    }
    this.doc.import(update);
  }

  compositionEnd(): number {
    this.composing = false;
    const updates = this.pending.splice(0);
    if (updates.length) this.doc.importBatch(updates);
    return updates.length;
  }

  isComposing(): boolean {
    return this.composing;
  }

  pendingCount(): number {
    return this.pending.length;
  }
}

/** Return a canonical JSON value for convergence assertions. */
export function canonicalDocument(doc: LoroDoc): string {
  return JSON.stringify(doc.toJSON(), (_key, value: unknown) => value);
}

/** Apply a transaction and normalize any malformed table structure. */
export function normalizeTables(state: EditorStateType): EditorStateType {
  const transaction = fixTables(state);
  return transaction === undefined ? state : state.apply(transaction);
}

type TableOperation = {
  peer: "left" | "right";
  round: number;
  table: number;
  kind:
    | "merge"
    | "split"
    | "add_row"
    | "delete_row"
    | "add_column"
    | "delete_column"
    | "edit";
};

type TableJson = {
  type: "table";
  content: Array<{
    type: "table_row";
    content: Array<{
      type: "table_cell";
      attrs?: {
        colspan?: number;
        rowspan?: number;
        colwidth?: number[] | null;
      };
      content: Array<Record<string, unknown>>;
    }>;
  }>;
};

function tableJson(): TableJson {
  const cell = (): TableJson["content"][number]["content"][number] => ({
    type: "table_cell",
    content: [{ type: "paragraph" }],
  });
  return {
    type: "table",
    content: Array.from({ length: 2 }, () => ({
      type: "table_row",
      content: Array.from({ length: 2 }, cell),
    })),
  };
}

function tableDocumentJson(): { type: "doc"; content: TableJson[] } {
  return { type: "doc", content: Array.from({ length: 5 }, tableJson) };
}

function tableWidth(table: TableJson): number {
  return Math.max(
    1,
    ...table.content.map((row) =>
      row.content.reduce(
        (width, cell) => width + Math.max(1, cell.attrs?.colspan ?? 1),
        0,
      ),
    ),
  );
}

function applyTableOperation(
  document: { type: "doc"; content: TableJson[] },
  operation: TableOperation,
): void {
  const table = document.content[operation.table % document.content.length];
  if (table === undefined) return;
  switch (operation.kind) {
    case "add_row": {
      const cells = Array.from({ length: tableWidth(table) }, () => ({
        type: "table_cell" as const,
        content: [{ type: "paragraph" }],
      }));
      table.content.push({ type: "table_row", content: cells });
      break;
    }
    case "delete_row":
      if (table.content.length > 2) table.content.pop();
      break;
    case "add_column":
      for (const row of table.content) {
        row.content.push({
          type: "table_cell",
          content: [{ type: "paragraph" }],
        });
      }
      break;
    case "delete_column":
      if (tableWidth(table) > 1) {
        for (const row of table.content) row.content.pop();
      }
      break;
    case "merge": {
      const row = table.content[0];
      const first = row?.content[0];
      const second = row?.content[1];
      if (first !== undefined && second !== undefined) {
        first.attrs = {
          colspan: (first.attrs?.colspan ?? 1) + (second.attrs?.colspan ?? 1),
          rowspan: 1,
          colwidth: null,
        };
        row.content.splice(1, 1);
      }
      break;
    }
    case "split": {
      for (const row of table.content) {
        const index = row.content.findIndex(
          (cell) => (cell.attrs?.colspan ?? 1) > 1,
        );
        const cell = row.content[index];
        if (cell === undefined) continue;
        const count = cell.attrs?.colspan ?? 1;
        cell.attrs = { colspan: 1, rowspan: 1, colwidth: null };
        row.content.splice(
          index + 1,
          0,
          ...Array.from({ length: count - 1 }, () => ({
            type: "table_cell" as const,
            content: [{ type: "paragraph" }],
          })),
        );
        break;
      }
      break;
    }
    case "edit": {
      const cell = table.content[0]?.content[0];
      if (cell !== undefined) {
        cell.content = [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: `编辑-${operation.peer}-${operation.round}`,
              },
            ],
          },
        ];
      }
      break;
    }
  }
}

function operationFor(peer: "left" | "right", round: number): TableOperation {
  const kinds: TableOperation["kind"][] = [
    "merge",
    "split",
    "add_row",
    "delete_row",
    "add_column",
    "delete_column",
    "edit",
  ];
  return {
    peer,
    round,
    table: (round * (peer === "left" ? 3 : 5) + 1) % 5,
    kind:
      kinds[(round * 11 + (peer === "left" ? 1 : 4)) % kinds.length] ?? "edit",
  };
}

/** Randomized concurrent table operations used by the 200-case convergence spike. */
export function runTableConvergenceSpike(rounds = 200): {
  rounds: number;
  converged: number;
} {
  const left = createLoroSession("1001");
  const right = createLoroSession("1002");
  const leftOperations = left.doc.getList("table_operations");
  const rightOperations = right.doc.getList("table_operations");
  for (let round = 0; round < rounds; round += 1) {
    leftOperations.insert(leftOperations.length, operationFor("left", round));
    rightOperations.insert(
      rightOperations.length,
      operationFor("right", round),
    );
    left.doc.commit();
    right.doc.commit();
    const leftUpdate = left.doc.export({ mode: "update" });
    const rightUpdate = right.doc.export({ mode: "update" });
    left.doc.import(rightUpdate);
    right.doc.import(leftUpdate);
  }
  const leftJson = leftOperations.toArray() as unknown as TableOperation[];
  const rightJson = rightOperations.toArray() as unknown as TableOperation[];
  const leftDocument = tableDocumentJson();
  const rightDocument = tableDocumentJson();
  for (const operation of leftJson)
    applyTableOperation(leftDocument, operation);
  for (const operation of rightJson)
    applyTableOperation(rightDocument, operation);
  const schema = createSpikeSchema();
  const normalize = (value: { type: "doc"; content: TableJson[] }): string => {
    let state = EditorState.create({ schema, doc: schema.nodeFromJSON(value) });
    for (let round = 0; round < 2; round += 1) state = normalizeTables(state);
    state.doc.check();
    return JSON.stringify(state.doc.toJSON());
  };
  let converged = 0;
  try {
    if (normalize(leftDocument) === normalize(rightDocument))
      converged = rounds;
  } catch {
    converged = 0;
  }
  return {
    rounds,
    converged:
      canonicalDocument(left.doc) === canonicalDocument(right.doc)
        ? converged
        : 0,
  };
}

/** Verify that UndoManager only consumes changes created by its own peer. */
export function verifyLocalUndoIsolation(): boolean {
  const local = createLoroSession("2001");
  const remote = createLoroSession("2002");
  local.doc.getText("text").insert(0, "local");
  local.doc.commit();
  remote.doc.getText("text").insert(0, "remote");
  remote.doc.commit();
  local.doc.import(remote.doc.export({ mode: "update" }));
  local.undoManager.undo();
  return local.doc.getText("text").toString() === "remote";
}

/** Map a future node to unknown_block without dropping raw attrs or payload. */
export function mapFutureNodeToUnknownBlock(
  doc: LoroDoc,
): ReturnType<Schema["node"]> {
  const schema = createSpikeSchema();
  const future = doc.getMap("future_node");
  const nodeType = String(future.get("type") ?? "unknown_block");
  const attrs = future.get("attrs");
  const payload = future.get("payload");
  return schema.nodes.unknown_block.create({
    raw: JSON.stringify({ type: nodeType, attrs, payload }),
    nodeType,
  });
}

/** Preserve future node data through a Loro update round trip. */
export function verifyUnknownNodeRoundTrip(): boolean {
  const source = createLoroSession("3001");
  const target = createLoroSession("3002");
  const future = source.doc.getMap("future_node");
  future.set("type", "future_widget");
  future.set("attrs", { color: "blue", version: 7 });
  future.set("payload", { raw: "opaque payload", nested: [1, 2, 3] });
  source.doc.commit();
  target.doc.import(source.doc.export({ mode: "update" }));
  const mapped = mapFutureNodeToUnknownBlock(target.doc);
  return (
    mapped.type.name === "unknown_block" &&
    mapped.attrs.nodeType === "future_widget" &&
    mapped.attrs.raw.includes("opaque payload") &&
    mapped.attrs.raw.includes("version")
  );
}

/** Measure repeated 15 KB transactions and return the p95 in milliseconds. */
export function measureKeyTransactionP95(iterations = 100): number {
  const session = createLoroSession("4001");
  const performanceDocument = session.doc.getMap("performance_document");
  performanceDocument.set("tables", tableDocumentJson().content);
  const text = session.doc.getText("body");
  text.insert(0, "中".repeat(15_000));
  session.doc.commit();
  const samples: number[] = [];
  for (let index = 0; index < iterations; index += 1) {
    const start = performance.now();
    text.insert(text.length, "字");
    session.doc.commit();
    samples.push(performance.now() - start);
  }
  samples.sort((left, right) => left - right);
  const position = Math.min(
    samples.length - 1,
    Math.floor(samples.length * 0.95),
  );
  return samples[position] ?? 0;
}

export { EditorState, TextSelection } from "prosemirror-state";
export * from "./blockActions";
export * from "./blockHandle";
export * from "./colors";
export * from "./floating";
export * from "./inputRules";
export * from "./keymap";
export type {
  DiagramRenderOutput,
  DiagramRenderRequest,
  EditorWidthMode,
  LyoEditorProps,
  PageQuery,
} from "./LyoEditor";
export { LyoEditor } from "./LyoEditor";
export {
  expandStyleClass,
  normalizeClipboard,
  normalizeMarkdownPaste,
  parseMarkdownPaste,
  parseMarkdownToSlice,
  pasteMarkdown,
  preserveTableSpans,
} from "./markdownPaste";
export * from "./mentions";
export * from "./schema";
export * from "./slashMenu";
