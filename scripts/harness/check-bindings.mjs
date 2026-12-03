import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { targetArg, run, fail } from "./common.mjs";
const root = targetArg();
const target = path.join(root, "packages/bindings/src/generated/bindings.ts");
const fixtureTarget = path.join(root, "bindings.ts");
const file = fs.existsSync(target) ? target : fixtureTarget;
if (!fs.existsSync(file)) fail("bindings output missing");
const text = fs.readFileSync(file, "utf8");
if (!text.startsWith("// GENERATED FILE — DO NOT EDIT\n")) fail("bindings output is missing generated header");
const typeTarget = path.join(path.dirname(file), "types.ts");
const types = fs.existsSync(typeTarget) ? fs.readFileSync(typeTarget, "utf8") : text;
if (!/HealthResponse/.test(text) || !/healthPing/.test(text) || !/health_ping/.test(text) || !/ok\s*:\s*boolean/.test(types)) fail("health_ping binding export is inconsistent");
if (root === process.cwd()) {
  const structuredCommands = [
    "default_export_dir",
    "export_markdown",
    "export_pdf",
    "import_markdown",
    "import_wolai",
    "health_ping",
    "list_pages",
    "list_trash",
    "list_recent",
    "create_page",
    "rename_page",
    "set_page_icon",
    "move_page",
    "toggle_pin",
    "record_page_opened",
    "soft_delete_page",
    "restore_page",
    "purge_expired_trash",
    "get_document_meta",
    "search_pages",
    "list_backlinks",
    "extract_outline",
    "list_revisions",
    "create_revision",
    "restore_revision",
    "diff_revision",
    "create_local_snapshot",
    "get_vault_status",
    "upload_snapshot_to_koofr",
    "save_first_paint_cache",
    "load_first_paint_cache",
    "get_diagram_svg",
    "put_diagram_svg",
    "prune_diagram_cache",
    "attachment_put",
    "attachment_meta",
    "attachment_open",
    "attachment_download",
    "attachment_reveal",
  ];
  for (const name of structuredCommands) {
    if (!text.includes(`("${name}",`)) fail(`missing IPC command binding: ${name}`);
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lyo-bindings-"));
  const tempFile = path.join(tempDir, "bindings.ts");
  const result = run("cargo", ["run", "--quiet", "-p", "lyo-app", "--bin", "export-bindings", "--", "--out", tempFile], root);
  if (result.status !== 0) fail(result.stderr || result.stdout || "binding export failed");
  const generated = fs.readFileSync(tempFile, "utf8");
  const generatedTypes = fs.readFileSync(path.join(tempDir, "types.ts"), "utf8");
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (generated !== text || generatedTypes !== types) fail("bindings drift detected");
}
console.log("check-bindings: ok");
