import fs from "node:fs";
import path from "node:path";
import { targetArg, files, fail } from "./common.mjs";
const root = targetArg();
const mustFail = path.join(root, "tests", "fixtures", "harness", "must-fail") + path.sep;
const allowed = ["https://sync.lyo.local","https://koofr.eu","https://schema.tauri.app","https://biomejs.dev"];
const bad = [];
for (const file of files(root, [".ts",".tsx",".js",".jsx",".json",".html",".css"])) {
  if (file.includes("node_modules") || file.includes(`${path.sep}src-tauri${path.sep}gen${path.sep}`)) continue;
  if (root === process.cwd() && file.startsWith(mustFail)) continue;
  for (const url of fs.readFileSync(file,"utf8").match(/https?:\/\/[A-Za-z0-9._~\/-]+/g) ?? []) if (!allowed.some((x)=>url.startsWith(x))) bad.push(url+" in "+file);
}
const tauri = path.join(root,"apps/lyo-app/src-tauri/tauri.conf.json");
if (fs.existsSync(tauri) && /unsafe-eval/.test(fs.readFileSync(tauri,"utf8"))) bad.push("unsafe-eval in CSP");
if (bad.length) fail("offline violations:\n"+bad.join("\n"));
console.log("check-offline: ok");
