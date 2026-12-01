import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { targetArg, run, fail } from "./common.mjs";
const root = targetArg();
const schemaFile = path.join(root, "packages/doc-schema/schema.json");
if (!fs.existsSync(schemaFile)) fail("missing schema.json");
const schema = JSON.parse(fs.readFileSync(schemaFile, "utf8"));
if (schema.schema_version !== 1 || !schema.nodes?.unknown_block || !schema.marks?.link || !Array.isArray(schema.semantic_colors)) fail("invalid schema contract");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lyo-schema-"));
const result = run("node", ["packages/doc-schema/scripts/generate.mjs", "--root", root, "--out-dir", temp], root);
if (result.status !== 0) fail(result.stderr || "schema generation failed");
for (const relative of ["packages/doc-schema/src/generated/schema.ts", "crates/lyo-core/src/schema_gen.rs"]) {
  const expected = path.join(root, relative);
  const generated = path.join(temp, relative);
  if (!fs.existsSync(expected) || !fs.existsSync(generated) || fs.readFileSync(expected, "utf8") !== fs.readFileSync(generated, "utf8")) fail(`schema drift detected: ${relative}`);
}
const tokens = run("node", ["packages/design-tokens/scripts/generate.mjs", "--root", root, "--out-dir", temp], root);
if (tokens.status !== 0) fail(tokens.stderr || "token generation failed");
for (const relative of ["packages/design-tokens/src/generated/tokens.css", "packages/design-tokens/src/generated/tokens.ts", "packages/design-tokens/src/generated/tokens.typ"]) {
  const expected = path.join(root, relative);
  const generated = path.join(temp, relative);
  if (!fs.existsSync(expected) || !fs.existsSync(generated) || fs.readFileSync(expected, "utf8") !== fs.readFileSync(generated, "utf8")) fail(`token drift detected: ${relative}`);
}
fs.rmSync(temp, { recursive: true, force: true });
console.log("check-doc-schema: ok");
