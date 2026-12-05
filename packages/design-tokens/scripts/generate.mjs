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
    ? fs.mkdtempSync(path.join(os.tmpdir(), "lyo-tokens-check-"))
    : root;
const t = JSON.parse(
  fs.readFileSync(
    path.join(root, "packages/design-tokens/tokens.json"),
    "utf8",
  ),
);
const header = "/* GENERATED FILE — DO NOT EDIT */\n";
const vars = [];
for (const [k, v] of Object.entries(t.colors)) vars.push(["color-" + k, v]);
vars.push(
  ["grid", String(t.grid) + "px"],
  ["font-size-body", t.typography.body_size],
  ["font-size-mobile-body", t.typography.mobile_body_size],
  ["line-height-body", String(t.typography.line_height)],
  ["paragraph-gap", t.typography.paragraph_gap],
  ["heading-1", t.typography.h1],
  ["heading-2", t.typography.h2],
  ["heading-3", t.typography.h3],
  ["heading-4", t.typography.h4],
  ["content-width", t.typography.content_width],
  ["font-macos", t.fonts.macos],
  ["font-windows", t.fonts.windows],
  ["font-android", t.fonts.android],
  ["font-code", t.fonts.code],
);
for (const [name, value] of Object.entries(t.semantic)) {
  vars.push(
    ["semantic-" + name + "-text", value.light_text],
    ["semantic-" + name + "-bg", value.light_bg],
  );
}
const dark = [];
for (const [name, value] of Object.entries(t.semantic))
  dark.push(
    ["semantic-" + name + "-text", value.dark_text],
    ["semantic-" + name + "-bg", value.dark_bg],
  );
const RESERVED_UI_GROUPS = new Set(["shell", "callout", "swatch"]);
const UI_NAME = /^[a-z][a-z0-9-]*$/;
const seenTokenNames = new Set(vars.map(([name]) => name));
for (const [group, values] of Object.entries(t.ui ?? {})) {
  if (RESERVED_UI_GROUPS.has(group))
    throw new Error(`ui token group "${group}" is reserved for component-local vars`);
  if (!UI_NAME.test(group)) throw new Error(`invalid ui token name: ${group}`);
  const flatten = (prefix, value) => {
    if (typeof value === "string") {
      const name = prefix;
      if (seenTokenNames.has(name)) throw new Error(`duplicate token name: ${name}`);
      seenTokenNames.add(name);
      vars.push([name, value]);
      return;
    }
    if (!value || typeof value !== "object" || typeof value.light !== "string" || typeof value.dark !== "string")
      throw new Error(`ui token ${prefix} must be a string or {light, dark}`);
    const name = prefix;
    if (seenTokenNames.has(name)) throw new Error(`duplicate token name: ${name}`);
    seenTokenNames.add(name);
    vars.push([name, value.light]);
    dark.push([name, value.dark]);
  };
  const walk = (prefix, value) => {
    if (
      typeof value === "string" ||
      (value &&
        typeof value === "object" &&
        ("light" in value || "dark" in value))
    ) {
      flatten(prefix, value);
      return;
    }
    if (!value || typeof value !== "object") throw new Error(`ui token ${prefix} must be a string or {light, dark}`);
    for (const [key, child] of Object.entries(value)) {
      if (key !== "DEFAULT" && !UI_NAME.test(key) && !/^\d+$/.test(key)) throw new Error(`invalid ui token name: ${key}`);
      walk(key === "DEFAULT" ? prefix : `${prefix}-${key}`, child);
    }
  };
  walk(group, values);
}
const css =
  header +
  ":root {\n" +
  vars.map(([k, v]) => "  --lyo-" + k + ": " + v + ";").join("\n") +
  '\n}\n[data-theme="dark"] {\n' +
  dark.map(([k, v]) => "  --lyo-" + k + ": " + v + ";").join("\n") +
  "\n}\n";
const ts =
  "// GENERATED FILE — DO NOT EDIT\nexport const tokens = " +
  JSON.stringify(Object.fromEntries(vars.map(([k, v]) => [k, v])), null, 2) +
  " as const;\nexport const darkTokens = " +
  JSON.stringify(Object.fromEntries(dark.map(([k, v]) => [k, v])), null, 2) +
  " as const;\n";
const typ =
  "// GENERATED FILE — DO NOT EDIT\n" +
  vars
    .map(
      ([k, v]) =>
        "#let lyo-" + k.replaceAll("_", "-") + " = " + JSON.stringify(v),
    )
    .join("\n") +
  "\n" +
  dark
    .map(
      ([k, v]) =>
        "#let lyo-dark-" + k.replaceAll("_", "-") + " = " + JSON.stringify(v),
    )
    .join("\n") +
  "\n";
const outputs = [
  [path.join(outDir, "packages/design-tokens/src/generated/tokens.css"), css],
  [path.join(outDir, "packages/design-tokens/src/generated/tokens.ts"), ts],
  [path.join(outDir, "packages/design-tokens/src/generated/tokens.typ"), typ],
];
for (const [file, content] of outputs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
if (check) {
  for (const [relative] of outputs) {
    const expected = path.join(root, path.relative(outDir, relative));
    if (!fs.existsSync(expected) || fs.readFileSync(expected, "utf8") !== fs.readFileSync(relative, "utf8")) {
      console.error(`generated tokens drift: ${path.relative(root, expected)}`);
      process.exitCode = 1;
    }
  }
  if (outArg < 0) fs.rmSync(outDir, { recursive: true, force: true });
}
