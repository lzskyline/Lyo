import { type EditorState, Plugin } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { editorSchema } from "./schema";

export type SlashMenuItem = {
  type: string;
  label: string;
  aliases: string[];
  initials: string;
  engine?: "mermaid" | "plantuml";
};

export const slashMenuItems: readonly SlashMenuItem[] = [
  {
    type: "paragraph",
    label: "文本",
    aliases: ["text", "文本"],
    initials: "wb",
  },
  {
    type: "heading",
    label: "标题",
    aliases: ["heading", "标题"],
    initials: "bt",
  },
  {
    type: "bullet_list",
    label: "项目符号列表",
    aliases: ["bullet", "列表"],
    initials: "xmhb",
  },
  {
    type: "ordered_list",
    label: "编号列表",
    aliases: ["ordered", "编号"],
    initials: "bhb",
  },
  {
    type: "task_list",
    label: "待办",
    aliases: ["todo", "task", "待办"],
    initials: "db",
  },
  {
    type: "toggle",
    label: "折叠块",
    aliases: ["toggle", "折叠"],
    initials: "zd",
  },
  {
    type: "blockquote",
    label: "引用",
    aliases: ["quote", "引用"],
    initials: "yy",
  },
  {
    type: "callout",
    label: "提示框",
    aliases: ["callout", "提示"],
    initials: "ts",
  },
  {
    type: "code_block",
    label: "代码块",
    aliases: ["code", "代码"],
    initials: "dm",
  },
  { type: "table", label: "表格", aliases: ["table", "表格"], initials: "bg" },
  {
    type: "diagram",
    label: "Mermaid",
    aliases: ["mermaid"],
    initials: "mm",
    engine: "mermaid",
  },
  {
    type: "diagram",
    label: "PlantUML",
    aliases: ["plantuml"],
    initials: "pu",
    engine: "plantuml",
  },
  {
    type: "math_block",
    label: "数学公式",
    aliases: ["math", "公式"],
    initials: "gs",
  },
  {
    type: "horizontal_rule",
    label: "分割线",
    aliases: ["hr", "分割线"],
    initials: "fgx",
  },
  { type: "image", label: "图片", aliases: ["image", "图片"], initials: "tp" },
  {
    type: "file_attachment",
    label: "附件",
    aliases: ["file", "附件"],
    initials: "fj",
  },
  {
    type: "unknown_block",
    label: "未知块",
    aliases: ["unknown"],
    initials: "wz",
  },
];

export function filterSlashMenu(query: string): SlashMenuItem[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return [...slashMenuItems];
  return slashMenuItems.filter((item) =>
    [item.type, item.label, item.initials, ...item.aliases].some((field) =>
      field.toLocaleLowerCase().includes(normalized),
    ),
  );
}

export const filterSlashCommands = filterSlashMenu;

export type SlashCommand = (
  state: EditorState,
  item: SlashMenuItem,
) => EditorState;

export function applySlashCommand(
  state: EditorState,
  item: SlashMenuItem,
): EditorState {
  const { $from } = state.selection;
  const position = $from.before($from.depth);
  const current = $from.node($from.depth);
  const replacement = createSlashBlock(state, item);
  if (!replacement) return state;
  return state.apply(
    state.tr.replaceWith(position, position + current.nodeSize, replacement),
  );
}

function createSlashBlock(
  state: EditorState,
  item: SlashMenuItem,
): import("prosemirror-model").Node | undefined {
  const schema = state.schema ?? editorSchema;
  const paragraph = schema.nodes.paragraph.create();
  if (item.type === "paragraph") return paragraph;
  if (item.type === "heading") return schema.nodes.heading.create({ level: 1 });
  if (item.type === "code_block")
    return schema.nodes.code_block.create({ language: null, wrap: false });
  if (item.type === "bullet_list" || item.type === "ordered_list") {
    const itemNode = schema.nodes.list_item.create(null, paragraph);
    return schema.nodes[item.type].create(
      item.type === "ordered_list" ? { order: 1 } : null,
      itemNode,
    );
  }
  if (item.type === "task_list")
    return schema.nodes.task_list.create(
      null,
      schema.nodes.task_item.create({ checked: false }, paragraph),
    );
  if (item.type === "blockquote")
    return schema.nodes.blockquote.create(null, paragraph);
  if (item.type === "callout")
    return schema.nodes.callout.create(
      { tone: "default", icon: null },
      paragraph,
    );
  if (item.type === "toggle")
    return schema.nodes.toggle.create(
      { open: false, summary: null },
      paragraph,
    );
  if (item.type === "table") {
    const rows = Array.from({ length: 2 }, (_, rowIndex) =>
      schema.nodes.table_row.create(
        null,
        Array.from({ length: 2 }, (_, _columnIndex) =>
          (rowIndex === 0
            ? schema.nodes.table_header
            : schema.nodes.table_cell
          ).create(
            {
              colspan: 1,
              rowspan: 1,
              ...(rowIndex === 0 ? {} : { background: "default" }),
            },
            paragraph,
          ),
        ),
      ),
    );
    return schema.nodes.table.create(null, rows);
  }
  if (item.type === "horizontal_rule")
    return schema.nodes.horizontal_rule.create();
  if (item.type === "diagram")
    return schema.nodes.diagram.create({
      engine: item.engine ?? "mermaid",
      source: "",
    });
  if (item.type === "math_block")
    return schema.nodes.math_block.create({ source: "" });
  if (item.type === "image")
    return schema.nodes.image.create({
      src: "",
      alt: null,
      width: null,
      align: "center",
      caption: null,
    });
  if (item.type === "file_attachment")
    return schema.nodes.file_attachment.create({
      id: "",
      name: "",
      mime: "application/octet-stream",
      size: 0,
    });
  if (item.type === "unknown_block")
    return schema.nodes.unknown_block.create({
      original_type: "unknown_block",
      raw: "",
    });
  return undefined;
}

export function executeSlashCommand(
  state: EditorState,
  dispatch: (transaction: import("prosemirror-state").Transaction) => void,
  commandId: string,
): boolean {
  const item = slashMenuItems.find(
    (candidate) =>
      candidate.type === commandId || candidate.label === commandId,
  );
  if (!item) return false;
  const { $from } = state.selection;
  const position = $from.before($from.depth);
  const current = $from.node($from.depth);
  const replacement = createSlashBlock(state, item);
  if (!replacement) return false;
  const transaction = state.tr.replaceWith(
    position,
    position + current.nodeSize,
    replacement,
  );
  if (!transaction.docChanged) return false;
  dispatch(transaction);
  return true;
}

export function createSlashMenuPlugin(
  onOpen?: (query: string, items: SlashMenuItem[]) => void,
  onMention?: (query: string, heading?: string) => void,
): Plugin {
  return new Plugin({
    props: {
      handleTextInput(view: EditorView, from, _to, text) {
        const line = view.state.doc.textBetween(
          Math.max(0, from - 32),
          from,
          "\n",
          "\n",
        );
        const mentionText = line + text;
        const mentionAt = mentionText.lastIndexOf("@");
        const mentionLink = mentionText.lastIndexOf("[[");
        if (mentionAt >= 0 && mentionAt > mentionLink) {
          const body = mentionText.slice(mentionAt + 1);
          const [query, heading] = body.split("#", 2);
          onMention?.(query ?? "", heading);
        } else if (mentionLink >= 0) {
          const body = mentionText.slice(mentionLink + 2);
          const [query, heading] = body.split("#", 2);
          onMention?.(query ?? "", heading);
        }
        const candidateLine = line + text;
        const slashIndex = candidateLine.lastIndexOf("/");
        if (slashIndex < 0) return false;
        const query = candidateLine.slice(slashIndex + 1);
        onOpen?.(query, filterSlashMenu(query));
        return false;
      },
    },
  });
}

export const slashMenuSearch = filterSlashMenu;
