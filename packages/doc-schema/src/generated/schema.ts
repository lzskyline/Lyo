// GENERATED FILE — DO NOT EDIT
export const schemaVersion = 1 as const;
export const nodeNames = ["doc","paragraph","heading","bullet_list","ordered_list","list_item","task_list","task_item","blockquote","callout","toggle","horizontal_rule","code_block","table","table_row","table_header","table_cell","image","file_attachment","diagram","math_block","unknown_block","text"] as const;
export const markNames = ["bold","italic","underline","strike","code","link","text_color","bg_color","math_inline","page_mention"] as const;
export const semanticColors = ["default","gray","red","orange","yellow","green","blue","purple"] as const;
export type NodeName = typeof nodeNames[number];
export type MarkName = typeof markNames[number];
export type SemanticColor = typeof semanticColors[number];
export type SchemaDefinition = { schemaVersion: typeof schemaVersion; nodes: readonly NodeName[]; marks: readonly MarkName[]; semanticColors: readonly SemanticColor[] };
export const schema: SchemaDefinition = { schemaVersion, nodes: nodeNames, marks: markNames, semanticColors };
