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
if (!/HealthResponse/.test(text) || !/healthPing/.test(text) || !/health_ping/.test(text) || !/ok\s*:\s*boolean/.test(text)) fail("health_ping binding export is inconsistent");
if (root === process.cwd()) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lyo-bindings-"));
  const tempFile = path.join(tempDir, "bindings.ts");
  const result = run("cargo", ["run", "--quiet", "-p", "lyo-app", "--bin", "export-bindings", "--", "--out", tempFile], root);
  if (result.status !== 0) fail(result.stderr || result.stdout || "binding export failed");
  const generated = fs.readFileSync(tempFile, "utf8");
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (generated !== text) fail("bindings drift detected");
}
console.log("check-bindings: ok");
