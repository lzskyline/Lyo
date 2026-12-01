import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
export function targetArg(argv = process.argv.slice(2)) {
  const i = argv.indexOf("--target");
  return i >= 0 && argv[i + 1] ? path.resolve(argv[i + 1]) : process.cwd();
}
export function files(root, extensions = []) {
  const result = [];
  if (!fs.existsSync(root)) return result;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules",".git","target","dist"].includes(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (!extensions.length || extensions.includes(path.extname(entry.name))) result.push(file);
    }
  };
  walk(root);
  return result;
}
export function fail(message) { console.error(message); process.exit(1); }
export function run(command, args, cwd) { return spawnSync(command, args, { cwd, encoding: "utf8" }); }
