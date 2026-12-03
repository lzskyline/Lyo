import fs from "node:fs";
import path from "node:path";
import { targetArg, fail } from "./common.mjs";
const root = targetArg();
const entry = path.join(root, "apps/lyo-app/src/main.tsx");
const fallback = path.join(root, "apps/main.ts");
if (!fs.existsSync(entry) && !fs.existsSync(fallback)) fail("startup entry missing");
const extensions = [".ts", ".tsx", ".js", ".jsx"];
const forbidden = ["mermaid", "@plantuml/core", "katex", "lowlight", "highlight.js"];
const visited = new Set();
const bad = [];
function resolveImport(from, specifier) {
  const base = specifier.startsWith("@lyo/")
    ? path.join(root, "packages", specifier.slice("@lyo/".length), "src", "index")
    : specifier.startsWith(".")
      ? path.resolve(path.dirname(from), specifier)
      : undefined;
  if (!base) return undefined;
  for (const candidate of [base, ...extensions.map((extension) => base + extension), ...extensions.map((extension) => path.join(base, "index" + extension))]) if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  return undefined;
}
function visit(file) {
  if (visited.has(file) || !fs.existsSync(file)) return;
  visited.add(file);
  const text = fs.readFileSync(file, "utf8");
  for (const match of text.matchAll(/(?:^|\n)\s*(?:import\s+(?!type\s)|export\s+)(?:[^'";]+from\s+)?['"]([^'"]+)['"]/g)) {
    const specifier = match[1];
    for (const dependency of forbidden) {
      if (specifier === dependency || specifier.startsWith(dependency + "/"))
        bad.push(`${specifier} in ${file}`);
    }
    const resolved = resolveImport(file, match[1]);
    if (resolved) visit(resolved);
  }
}
visit(fs.existsSync(entry) ? entry : fallback);
if (bad.length) fail("startup imports forbidden dependencies: " + bad.join(", "));
console.log("check-startup-imports: ok");
