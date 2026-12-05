import fs from "node:fs";
import path from "node:path";
import { targetArg, files, fail } from "./common.mjs";
const root = targetArg();
const candidates = ["editor", "ui", "diagrams"].flatMap((name) => files(path.join(root, "packages", name), [".css", ".scss", ".tsx", ".ts", ".jsx", ".js"]));
const appsRoot = path.join(root, "apps");
if (fs.existsSync(appsRoot)) for (const app of fs.readdirSync(appsRoot)) candidates.push(...files(path.join(appsRoot, app, "src"), [".css", ".scss", ".tsx", ".ts", ".jsx", ".js"]));
const patterns = [/#(?:[0-9a-f]{3,8})\b/i, /\b(?:rgb|rgba|hsl|hsla)\s*\(/i, /\bfont-size\s*:\s*\d+(?:\.\d+)?px/i, /\bline-height\s*:\s*(?:\d+(?:\.\d+)?)(?![\w.-])/i, /\bfont-family\s*:\s*[^;]+/i];
const bad = candidates.filter((file) => patterns.some((pattern) => pattern.test(fs.readFileSync(file, "utf8"))));
// Both violation classes are collected before failing, so a single must-fail fixture can
// keep covering hardcoded values and undefined tokens at the same time.
const problems = [];
if (bad.length) problems.push("Token violations:\n" + bad.join("\n"));

const tokenCss = path.join(root, "packages", "design-tokens", "src", "generated", "tokens.css");
const tokenDefinitions = new Set(
  fs.existsSync(tokenCss)
    ? [...fs.readFileSync(tokenCss, "utf8").matchAll(/--(lyo-[\w-]+)\s*:/g)].map((match) => match[1])
    : [],
);

// These variables are deliberately component-local derived values. They are not design tokens.
// TODO(main-control): migrate editor list-guide geometry to a generated token if it becomes shared.
// TODO(main-control): migrate editor callout state variables to a generated token if they become shared.
// TODO(main-control): migrate editor color aliases to a generated token if they become shared.
// TODO(main-control): migrate editor attachment tint to a generated token if it becomes shared.
// TODO(main-control): migrate UI shell geometry/depth aliases to a generated token if they become shared.
const allowedLocalVariables = new Set([
  "lyo-list-guide-inset",
  "lyo-callout-ink",
  "lyo-callout-bg",
  "lyo-callout-ring",
  "lyo-color-ink",
  "lyo-color-fill",
  "lyo-attachment-tint",
  "lyo-shell-left",
  "lyo-shell-right",
  "lyo-shell-depth",
]);
const missing = [];
for (const file of candidates.filter((candidate) => [".css", ".scss"].includes(path.extname(candidate)))) {
  const source = fs.readFileSync(file, "utf8");
  for (const match of source.matchAll(/var\(\s*--(lyo-[\w-]+)/g)) {
    const name = match[1];
    if (!tokenDefinitions.has(name) && !allowedLocalVariables.has(name)) {
      const line = source.slice(0, match.index).split(/\r?\n/).length;
      missing.push(`${path.relative(root, file)}:${line} --${name}`);
    }
  }
}
if (missing.length) problems.push("Undefined design tokens:\n" + missing.join("\n"));
if (problems.length) fail(problems.join("\n\n"));
console.log("check-tokens: ok");
