import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const rootArg = args.indexOf("--root");
const outArg = args.indexOf("--out-dir");
const check = args.includes("--check");
const root = rootArg >= 0 && args[rootArg + 1]
  ? path.resolve(args[rootArg + 1])
  : path.resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const outDir = outArg >= 0 && args[outArg + 1]
  ? path.resolve(args[outArg + 1])
  : check
    ? fs.mkdtempSync(path.join(os.tmpdir(), "lyo-schema-check-"))
    : root;
const source = JSON.parse(
  fs.readFileSync(path.join(root, "packages/doc-schema/schema.json"), "utf8"),
);
const header = "// GENERATED FILE — DO NOT EDIT\n";
const names = Object.keys(source.nodes);
const marks = Object.keys(source.marks);
const ts =
  header +
  "export const schemaVersion = " +
  source.schema_version +
  " as const;\n" +
  "export const nodeNames = " +
  JSON.stringify(names) +
  " as const;\n" +
  "export const markNames = " +
  JSON.stringify(marks) +
  " as const;\n" +
  "export const semanticColors = " +
  JSON.stringify(source.semantic_colors) +
  " as const;\n" +
  "export type NodeName = typeof nodeNames[number];\nexport type MarkName = typeof markNames[number];\nexport type SemanticColor = typeof semanticColors[number];\n" +
  "export type SchemaDefinition = { schemaVersion: typeof schemaVersion; nodes: readonly NodeName[]; marks: readonly MarkName[]; semanticColors: readonly SemanticColor[] };\n" +
  "export const schema: SchemaDefinition = { schemaVersion, nodes: nodeNames, marks: markNames, semanticColors };\n";
const rustList = (values) =>
  values.length <= 8
    ? "[" + values.map((value) => JSON.stringify(value)).join(", ") + ",]"
    : "[\n" +
      values.map((value) => "    " + JSON.stringify(value) + ",").join("\n") +
      "\n]";
const rust =
  header +
  "pub const SCHEMA_VERSION: u32 = " +
  source.schema_version +
  ";\n" +
  "pub const NODE_NAMES: &[&str] = &" +
  rustList(names) +
  ";\n" +
  "pub const MARK_NAMES: &[&str] = &" +
  rustList(marks) +
  ";\n" +
  "pub const SEMANTIC_COLORS: &[&str] = &" +
  rustList(source.semantic_colors) +
  ";\n" +
  "\n#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]\n#[serde(rename_all = \"snake_case\")]\npub enum NodeType {\n" +
  names.map((name) => "    " + name.split("_").map((part) => part[0].toUpperCase() + part.slice(1)).join("") + ",").join("\n") +
  "\n}\n\n#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]\n#[serde(rename_all = \"snake_case\")]\npub enum MarkType {\n" +
  marks.map((name) => "    " + name.split("_").map((part) => part[0].toUpperCase() + part.slice(1)).join("") + ",").join("\n") +
  "\n}\n\n#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]\n#[serde(rename_all = \"snake_case\")]\npub enum SemanticColor {\n" +
  source.semantic_colors.map((name) => "    " + name.split("_").map((part) => part[0].toUpperCase() + part.slice(1)).join("") + ",").join("\n") +
  "\n}\n";
const outputs = [
  [path.join(outDir, "packages/doc-schema/src/generated/schema.ts"), ts],
  [path.join(outDir, "crates/lyo-core/src/schema_gen.rs"), rust],
];
for (const [file, content] of outputs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const rustFile = path.join(outDir, "crates/lyo-core/src/schema_gen.rs");
spawnSync("rustfmt", [rustFile], { stdio: "ignore" });
if (check) {
  const expectedTs = path.join(root, "packages/doc-schema/src/generated/schema.ts");
  const generatedTs = path.join(outDir, "packages/doc-schema/src/generated/schema.ts");
  if (!fs.existsSync(expectedTs) || fs.readFileSync(expectedTs, "utf8") !== fs.readFileSync(generatedTs, "utf8")) {
    console.error(`generated schema drift: ${path.relative(root, expectedTs)}`);
    process.exitCode = 1;
  }
  const expected = path.join(root, "crates/lyo-core/src/schema_gen.rs");
  if (!fs.existsSync(expected) || fs.readFileSync(expected, "utf8") !== fs.readFileSync(rustFile, "utf8")) {
    console.error(`generated schema drift: ${path.relative(root, expected)}`);
    process.exitCode = 1;
  }
}
if (check && outArg < 0) fs.rmSync(outDir, { recursive: true, force: true });
