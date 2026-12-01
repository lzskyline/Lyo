import fs from "node:fs";
import path from "node:path";
import { targetArg, files, fail } from "./common.mjs";
const root = targetArg();
const core = path.join(root, "crates/lyo-core");
const coreText = files(core, [".toml", ".rs"]).map((file) => fs.readFileSync(file, "utf8")).join("\n");
if (/\b(?:tauri|axum)\b/i.test(coreText)) fail("lyo-core must not depend on tauri or axum");
const editor = path.join(root, "packages/editor");
const editorText = files(editor, [".ts", ".tsx", ".js", ".jsx", ".css"]).map((file) => fs.readFileSync(file, "utf8")).join("\n");
if (/@tauri-apps\//.test(editorText) || /window\.__TAURI__/.test(editorText)) fail("editor must not reference Tauri");
const packageFiles = files(path.join(root, "packages"), [".json"]).filter((file) => path.basename(file) === "package.json");
const graph = new Map();
for (const file of packageFiles) {
  const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
  const dependencies = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies }).filter((name) => name.startsWith("@lyo/"));
  graph.set(pkg.name, dependencies);
}
const visiting = new Set();
const visited = new Set();
function visit(name) {
  if (visiting.has(name)) fail(`internal package dependency cycle at ${name}`);
  if (visited.has(name)) return;
  visiting.add(name);
  for (const dependency of graph.get(name) ?? []) visit(dependency);
  visiting.delete(name);
  visited.add(name);
}
for (const name of graph.keys()) visit(name);
console.log("check-architecture: ok");
