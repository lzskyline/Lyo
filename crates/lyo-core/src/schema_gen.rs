// GENERATED FILE — DO NOT EDIT
pub const SCHEMA_VERSION: u32 = 1;
pub const NODE_NAMES: &[&str] = &[
    "doc",
    "paragraph",
    "heading",
    "bullet_list",
    "ordered_list",
    "list_item",
    "task_list",
    "task_item",
    "blockquote",
    "callout",
    "toggle",
    "horizontal_rule",
    "code_block",
    "table",
    "table_row",
    "table_header",
    "table_cell",
    "image",
    "file_attachment",
    "diagram",
    "math_block",
    "unknown_block",
    "text",
];
pub const MARK_NAMES: &[&str] = &[
    "bold",
    "italic",
    "underline",
    "strike",
    "code",
    "link",
    "text_color",
    "bg_color",
    "math_inline",
    "page_mention",
];
pub const SEMANTIC_COLORS: &[&str] = &[
    "default", "gray", "red", "orange", "yellow", "green", "blue", "purple",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeType {
    Doc,
    Paragraph,
    Heading,
    BulletList,
    OrderedList,
    ListItem,
    TaskList,
    TaskItem,
    Blockquote,
    Callout,
    Toggle,
    HorizontalRule,
    CodeBlock,
    Table,
    TableRow,
    TableHeader,
    TableCell,
    Image,
    FileAttachment,
    Diagram,
    MathBlock,
    UnknownBlock,
    Text,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MarkType {
    Bold,
    Italic,
    Underline,
    Strike,
    Code,
    Link,
    TextColor,
    BgColor,
    MathInline,
    PageMention,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SemanticColor {
    Default,
    Gray,
    Red,
    Orange,
    Yellow,
    Green,
    Blue,
    Purple,
}
