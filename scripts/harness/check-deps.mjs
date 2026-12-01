import fs from "node:fs";
import path from "node:path";
import { targetArg, run, fail } from "./common.mjs";
const root = targetArg();
const cargo = fs.readFileSync(path.join(root,"Cargo.toml"),"utf8");
const editor = fs.readFileSync(path.join(root,"packages/editor/package.json"),"utf8");
if (!/loro\s*=\s*\"=1\.19\.1\"/.test(cargo) || !/loro-crdt\"\s*:\s*\"1\.19\.1\"/.test(editor)) fail("Loro versions are not exactly aligned");
if (!/tauri-specta\s*=\s*(?:\"=2\.0\.0-rc\.29\"|\{[^}]*version\s*=\s*\"=2\.0\.0-rc\.29\"[^}]*\})/.test(cargo)) fail("tauri-specta must be exact");
if (root === process.cwd() && fs.existsSync(path.join(root,"Cargo.lock"))) { const r = run("cargo",["deny","check","licenses","bans","sources"],root); if (r.status !== 0) fail(r.stdout+r.stderr); }
console.log("check-deps: ok");
