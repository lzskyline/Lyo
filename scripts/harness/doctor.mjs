import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { commandLookupArgs, lookupCommand } from "./platform.mjs";
const tools = ["rustc", "cargo", "node", "pnpm", "just", "lefthook", "cargo-nextest", "cargo-deny", "rclone", "restic"];
const root = process.cwd();
const lookup = lookupCommand(process.platform);
let failed = false;
for (const tool of tools) {
  const result = spawnSync(lookup, commandLookupArgs(tool), { encoding: "utf8" });
  const ok = result.status === 0;
  console.log(`doctor: ${ok ? "ok" : "missing"} ${tool}${ok ? ` (${result.stdout.trim()})` : ""}`);
  if (!ok) failed = true;
}
if (process.env.CI === "true") {
  console.log("doctor: skipping git hooks in CI");
} else {
  for (const hook of [".git/hooks/pre-commit", ".git/hooks/commit-msg"]) {
    const ok = fs.existsSync(hook) && fs.statSync(hook).isFile();
    console.log(`doctor: ${ok ? "ok" : "missing"} hook ${hook}`);
    if (!ok) failed = true;
  }
}
for (const link of ["CLAUDE.md", "GEMINI.md", ".github/copilot-instructions.md"]) {
  const ok = fs.existsSync(link) && fs.lstatSync(link).isSymbolicLink() && fs.readlinkSync(link).includes("AGENTS.md");
  console.log(`doctor: ${ok ? "ok" : "missing"} AGENTS link ${link}`);
  if (!ok) failed = true;
}
if (failed) process.exit(1);
console.log("doctor: ready");
