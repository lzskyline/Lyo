import fs from "node:fs";
import path from "node:path";
import { targetArg, fail } from "./common.mjs";

const root = targetArg();
const sources = [];
for (const relative of ["docs/specs", "docs/roadmap/features.json"]) {
  const absolute = path.join(root, relative);
  if (!fs.existsSync(absolute)) continue;
  if (fs.statSync(absolute).isFile()) sources.push(absolute);
  else {
    const walk = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(file);
        else sources.push(file);
      }
    };
    walk(absolute);
  }
}
const pathPattern = /(?:^|[\s(`\["'])((?:docs|packages|crates|apps|scripts|tests)\/[A-Za-z0-9_./-]+|justfile)(?=$|[\s)\]"'`,.;:!?])/g;
const missing = new Map();
const temporary = new Set();
for (const source of sources) {
  const lines = fs.readFileSync(source, "utf8").split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const match of line.matchAll(pathPattern)) {
      const relative = match[1];
      if (relative.startsWith("/tmp/")) {
        temporary.add(`${path.relative(root, source)}:${index + 1} ${relative}`);
      } else if (!fs.existsSync(path.join(root, relative))) {
        const item = `${path.relative(root, source)}:${index + 1} ${relative}`;
        missing.set(item, item);
      }
    }
    for (const match of line.matchAll(/\/tmp\/[^\s)\]>,`]+/g)) temporary.add(`${path.relative(root, source)}:${index + 1} ${match[0]}`);
  });
}
if (missing.size) {
  console.log("missing repository-relative evidence paths:");
  for (const item of missing.values()) console.log(`  ${item}`);
}
if (temporary.size) {
  console.log("temporary evidence references:");
  for (const item of temporary) console.log(`  ${item}`);
}
console.log(`check-evidence-paths: ${missing.size} missing, ${temporary.size} temporary references`);
if (process.argv.includes("--strict") && missing.size) fail("evidence path check failed in --strict mode");
