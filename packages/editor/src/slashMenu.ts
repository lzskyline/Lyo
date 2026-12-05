import { Fragment, Slice } from "prosemirror-model";
import {
  type EditorState,
  Plugin,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { ReplaceStep } from "prosemirror-transform";
import type { EditorView } from "prosemirror-view";
import { isBlockList, listItemAt, replaceListItem } from "./blockActions";
import { emptyAttachmentAttrs } from "./fileAttachmentView";
import type { IconName } from "./Icon";
import { type MentionQuery, parseMentionQuery } from "./mentions";
import { editorSchema } from "./schema";

export type SlashMenuGroup = "basic" | "list" | "diagram" | "layout";
export const slashMenuGroupLabels: Record<SlashMenuGroup, string> = {
  basic: "基础块",
  list: "列表与结构",
  diagram: "媒体与图表",
  layout: "布局",
};

export type SlashMenuItem = {
  type: string;
  label: string;
  aliases: string[];
  initials: string;
  engine?: "mermaid" | "plantuml";
  level?: 1 | 2 | 3;
  group?: SlashMenuGroup;
  icon?: IconName;
  hint?: string;
  hidden?: boolean;
};

export const slashMenuItems: readonly SlashMenuItem[] = [
  {
    type: "paragraph",
    label: "文本",
    aliases: ["text", "文本"],
    initials: "wb",
    group: "basic",
    icon: "text",
  },
  {
    type: "heading",
    label: "标题",
    aliases: ["heading", "标题"],
    initials: "bt",
    group: "basic",
    icon: "heading-1",
    level: 1,
    hint: "#",
  },
  {
    type: "heading",
    label: "二级标题",
    aliases: ["h2", "二级标题", "标题2"],
    initials: "bt2",
    group: "basic",
    icon: "heading-2",
    level: 2,
    hint: "##",
  },
  {
    type: "heading",
    label: "三级标题",
    aliases: ["h3", "三级标题", "标题3"],
    initials: "bt3",
    group: "basic",
    icon: "heading-3",
    level: 3,
    hint: "###",
  },
  {
    type: "bullet_list",
    label: "项目符号列表",
    aliases: ["bullet", "列表"],
    initials: "xmhb",
    group: "list",
    icon: "list-bullet",
    hint: "-",
  },
  {
    type: "ordered_list",
    label: "编号列表",
    aliases: ["ordered", "编号"],
    initials: "bhb",
    group: "list",
    icon: "list-ordered",
    hint: "1.",
  },
  {
    type: "task_list",
    label: "待办",
    aliases: ["todo", "task", "待办"],
    initials: "db",
    group: "list",
    icon: "task",
    hint: "[]",
  },
  {
    type: "toggle",
    label: "折叠块",
    aliases: ["toggle", "折叠"],
    initials: "zd",
    group: "layout",
    icon: "toggle",
  },
  {
    type: "blockquote",
    label: "引用",
    aliases: ["quote", "引用"],
    initials: "yy",
    group: "basic",
    icon: "quote",
    hint: ">",
  },
  {
    type: "callout",
    label: "提示框",
    aliases: ["callout", "提示"],
    initials: "ts",
    group: "layout",
    icon: "callout",
  },
  {
    type: "code_block",
    label: "代码块",
    aliases: ["code", "代码"],
    initials: "dm",
    group: "basic",
    icon: "code-block",
    hint: "```",
  },
  {
    type: "table",
    label: "表格",
    aliases: ["table", "表格"],
    initials: "bg",
    group: "layout",
    icon: "table",
  },
  {
    type: "diagram",
    label: "Mermaid",
    aliases: ["mermaid"],
    initials: "mm",
    engine: "mermaid",
    group: "diagram",
    icon: "diagram",
  },
  {
    type: "diagram",
    label: "PlantUML",
    aliases: ["plantuml"],
    initials: "pu",
    engine: "plantuml",
    group: "diagram",
    icon: "diagram",
  },
  {
    type: "math_block",
    label: "数学公式",
    aliases: ["math", "公式"],
    initials: "gs",
    group: "diagram",
    icon: "math",
  },
  {
    type: "horizontal_rule",
    label: "分割线",
    aliases: ["hr", "分割线"],
    initials: "fgx",
    group: "layout",
    icon: "divider",
  },
  {
    type: "image",
    label: "图片",
    aliases: ["image", "图片"],
    initials: "tp",
    group: "diagram",
    icon: "image",
  },
  {
    type: "file_attachment",
    label: "附件",
    aliases: ["file", "附件"],
    initials: "fj",
    group: "diagram",
    icon: "attachment",
  },
  {
    type: "unknown_block",
    label: "未知块",
    aliases: ["unknown"],
    initials: "wz",
    group: "layout",
    hidden: true,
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

export function visibleSlashMenu(query: string): SlashMenuItem[] {
  return filterSlashMenu(query).filter((item) => !item.hidden);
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
  const tr = slashTransaction(state, item);
  return tr ? state.apply(tr) : state;
}

function createSlashBlock(
  state: EditorState,
  item: SlashMenuItem,
): import("prosemirror-model").Node | undefined {
  const schema = state.schema ?? editorSchema;
  const paragraph = schema.nodes.paragraph.create();
  if (item.type === "paragraph") return paragraph;
  if (item.type === "heading")
    return schema.nodes.heading.create({ level: item.level ?? 1 });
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
    return schema.nodes.toggle.create({ open: true, summary: null }, paragraph);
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
      widthPercent: null,
      align: "center",
      caption: null,
    });
  if (item.type === "file_attachment")
    return schema.nodes.file_attachment.create(emptyAttachmentAttrs);
  if (item.type === "unknown_block")
    return schema.nodes.unknown_block.create({
      original_type: "unknown_block",
      raw: "",
    });
  return undefined;
}

export type MenuTrigger =
  | { kind: "slash"; query: string; from: number; to: number }
  | ({ kind: "mention"; from: number; to: number } & MentionQuery);

export function editorMenuTrigger(state: EditorState): MenuTrigger | undefined {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code)
    return undefined;
  const line = state.doc.textBetween($from.start(), $from.pos, "\0", "\0");
  const slash = /(?:^|\s)(\/[^\s/\0]*)$/.exec(line)?.[1];
  if (slash !== undefined)
    return {
      kind: "slash",
      query: slash.slice(1),
      from: $from.pos - slash.length,
      to: $from.pos,
    };
  const token = /(?:^|\s)(@[^\s@[\]\0]*|\[\[[^[\]\0]*)$/.exec(line)?.[1];
  const mention = token && parseMentionQuery(token);
  if (mention)
    return {
      kind: "mention",
      ...mention,
      from: $from.pos - token.length,
      to: $from.pos,
    };
  return undefined;
}

function slashTransaction(
  state: EditorState,
  item: SlashMenuItem,
): Transaction | undefined {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock) return undefined;
  const replacement = createSlashBlock(state, item);
  if (!replacement) return undefined;
  const trigger = editorMenuTrigger(state);
  if (trigger?.kind === "mention") return undefined;
  const tr = state.tr;
  const keepBlock =
    !!trigger && (trigger.from !== $from.start() || trigger.to !== $from.end());
  if (trigger) tr.delete(trigger.from, trigger.to);

  const $cursor = tr.selection.$from;
  let listItemDepth = 0;
  let tableDepth = 0;
  for (let depth = $cursor.depth - 1; depth > 0; depth -= 1) {
    const name = $cursor.node(depth).type.name;
    if (name === "table_cell" || name === "table_header") break;
    if (name === "list_item" || name === "task_item") {
      listItemDepth = depth;
      break;
    }
  }
  if (item.type === "table") {
    // A new table goes after the outermost existing table. Keep its rows and
    // cells intact, even when the cursor sits in a list within a cell.
    for (let depth = $cursor.depth - 1; depth > 0; depth -= 1)
      if ($cursor.node(depth).type.name === "table") tableDepth = depth;
  }

  const blocks = Fragment.from(
    replacement.isAtom
      ? [replacement, state.schema.nodes.paragraph.create()]
      : replacement,
  );
  let position: number;
  if (item.type === "table" && tableDepth) {
    position = $cursor.after(tableDepth);
    const parent = $cursor.node(-1);
    const index = $cursor.index(-1);
    if (!keepBlock && trigger && parent.canReplace(index, index + 1)) {
      const step = new ReplaceStep(
        $cursor.before(),
        $cursor.after(),
        Slice.empty,
      );
      tr.step(step);
      position = step.getMap().map(position);
    }
    const $position = tr.doc.resolve(position);
    if (
      !$position.parent.canReplace($position.index(), $position.index(), blocks)
    )
      return undefined;
    tr.step(new ReplaceStep(position, position, new Slice(blocks, 0, 0)));
  } else if (listItemDepth) {
    const source = listItemAt(tr, $cursor.before(listItemDepth));
    if (!source) return undefined;
    if (isBlockList(replacement)) {
      if (source.parent.type === replacement.type) return tr;
      const targetItem = replacement.firstChild?.type;
      if (!targetItem) return undefined;
      const converted = replacement.copy(
        Fragment.from(
          targetItem.createChecked(source.node.attrs, source.node.content),
        ),
      );
      const start = replaceListItem(tr, source, Fragment.from(converted));
      if (start === null) return undefined;
      const offset = $cursor.pos - $cursor.start(listItemDepth);
      return tr.setSelection(TextSelection.create(tr.doc, start + 2 + offset));
    }
    let leading = keepBlock ? Fragment.from($cursor.parent) : Fragment.empty;
    let trailing = Fragment.empty;
    for (let depth = $cursor.depth - 1; depth >= listItemDepth; depth -= 1) {
      const wrapper = $cursor.node(depth);
      const index = $cursor.index(depth);
      leading = Fragment.fromArray(
        wrapper.content.content.slice(0, index),
      ).append(leading);
      trailing = trailing.append(
        Fragment.fromArray(wrapper.content.content.slice(index + 1)),
      );
      if (depth === listItemDepth) break;
      if (leading.size) leading = Fragment.from(wrapper.copy(leading));
      if (trailing.size) {
        const attrs =
          wrapper.type.name === "toggle" && leading.size
            ? { ...wrapper.attrs, summary: null }
            : wrapper.attrs;
        trailing = Fragment.from(wrapper.type.createChecked(attrs, trailing));
      } else if (
        !leading.size &&
        wrapper.type.name === "toggle" &&
        wrapper.attrs.summary
      ) {
        leading = Fragment.from(wrapper);
      }
    }
    const start = replaceListItem(
      tr,
      source,
      leading.append(blocks).append(trailing),
    );
    if (start === null) return undefined;
    position = start + leading.size;
  } else {
    const end = $cursor.after();
    position = keepBlock ? end : $cursor.before();
    const $position = tr.doc.resolve(position);
    if (
      !$position.parent.canReplace(
        $position.index(),
        $position.index() + Number(!keepBlock),
        blocks,
      )
    )
      return undefined;
    tr.step(new ReplaceStep(position, end, new Slice(blocks, 0, 0)));
  }
  if (item.type === "file_attachment")
    tr.setMeta("chooseAttachmentAt", position);
  if (item.type === "image") tr.setMeta("chooseImageAt", position);
  if (item.type === "toggle") tr.setMeta("focusToggleAt", position);
  const cursor = position + (replacement.isAtom ? replacement.nodeSize : 0) + 1;
  return tr.setSelection(TextSelection.near(tr.doc.resolve(cursor)));
}

export function executeSlashCommand(
  state: EditorState,
  dispatch: (transaction: Transaction) => void,
  commandId: string,
): boolean {
  const item = slashMenuItems.find(
    (candidate) =>
      candidate.type === commandId || candidate.label === commandId,
  );
  const transaction = item && slashTransaction(state, item);
  if (!transaction?.docChanged) return false;
  dispatch(transaction);
  return true;
}

export function createSlashMenuPlugin(
  onChange: (trigger: MenuTrigger | undefined) => void,
  onConfirm?: (trigger: MenuTrigger) => boolean,
  onNavigate?: (delta: 1 | -1, trigger: MenuTrigger) => boolean,
): Plugin {
  let active: MenuTrigger | undefined;
  let suppressed: MenuTrigger | undefined;
  let firstMiss = "";
  let composition: object | undefined;
  const sameSlash = (a: MenuTrigger | undefined, b: MenuTrigger | undefined) =>
    a?.kind === "slash" && b?.kind === "slash" && a.from === b.from;

  const close = () => {
    if (!active) return;
    active = undefined;
    onChange(undefined);
  };

  const refresh = (view: EditorView) => {
    const trigger = editorMenuTrigger(view.state);
    if (!trigger) {
      suppressed = undefined;
      firstMiss = "";
      close();
      return;
    }
    if (
      sameSlash(suppressed, trigger) &&
      trigger.query.startsWith(suppressed?.query ?? "")
    )
      return;
    suppressed = undefined;
    if (
      trigger.kind === "slash" &&
      visibleSlashMenu(trigger.query).length === 0
    ) {
      if (
        !sameSlash(active, trigger) ||
        !trigger.query.startsWith(firstMiss) ||
        !firstMiss
      )
        firstMiss = trigger.query;
      if (Array.from(trigger.query.slice(firstMiss.length)).length >= 3) {
        suppressed = trigger;
        close();
        return;
      }
    } else firstMiss = "";
    if (
      trigger.kind === active?.kind &&
      trigger.from === active.from &&
      trigger.to === active.to &&
      trigger.query === active.query &&
      (trigger.kind !== "mention" ||
        (active.kind === "mention" && trigger.heading === active.heading))
    )
      return;
    active = trigger;
    onChange(active);
  };

  return new Plugin({
    props: {
      handleKeyDown(view, event) {
        if (
          !active ||
          composition ||
          view.composing ||
          event.isComposing ||
          event.keyCode === 229 ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey
        )
          return false;
        if (event.key === "Enter") return onConfirm?.(active) ?? false;
        if (event.key === "ArrowDown" && onNavigate)
          return onNavigate(1, active);
        if (event.key === "ArrowUp" && onNavigate)
          return onNavigate(-1, active);
        if (event.key !== "Escape") return false;
        suppressed = active;
        close();
        return true;
      },
      handleDOMEvents: {
        compositionstart() {
          composition = undefined;
          return false;
        },
        compositionend(view) {
          const finishing = {};
          composition = finishing;
          // ProseMirror may schedule its final DOM flush after this handler.
          queueMicrotask(() =>
            queueMicrotask(() => {
              if (view.isDestroyed || composition !== finishing) return;
              composition = undefined;
              if (view.editable && !view.composing) refresh(view);
            }),
          );
          return false;
        },
      },
    },
    view() {
      return {
        update(view, previous) {
          if (!view.editable) {
            close();
            return;
          }
          if (view.composing || composition) return;
          if (view.state.doc.eq(previous.doc)) {
            if (!view.state.selection.eq(previous.selection)) {
              suppressed = undefined;
              firstMiss = "";
              close();
            }
            return;
          }
          refresh(view);
        },
      };
    },
  });
}

export const slashMenuSearch = filterSlashMenu;
