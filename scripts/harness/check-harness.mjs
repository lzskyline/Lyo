import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
const root = process.cwd();
const rules = ["tokens","architecture","doc-schema","bindings","specs","deps","offline","startup-imports","agents","commit-msg"];
const fixtureRoot = path.join(root,"scripts/harness/fixtures/must-fail");
const dirs = fs.readdirSync(fixtureRoot).filter((name)=>fs.statSync(path.join(fixtureRoot,name)).isDirectory());
const fixtureNames = new Map(rules.map((rule) => [rule, rule === "specs" ? "check-specs" : rule]));
if (rules.length !== dirs.length || !rules.every((rule)=>dirs.includes(fixtureNames.get(rule)))) throw new Error("rule and fixture counts differ");
for (const rule of rules) {
  const script = path.join(root,"scripts/harness","check-"+rule+".mjs");
  let okArgs = [];
  let messageFile;
  if (rule === "commit-msg") {
    messageFile = path.join(os.tmpdir(), `lyo-check-harness-${process.pid}.msg`);
    fs.writeFileSync(messageFile, "feat(harness): validate commit message\n\nFeature: F-004\nExecutor: codex/icodeproxy/gpt-6.2-sol\nRisk-Review: harness\n");
    okArgs = [messageFile, "--staged-files", "docs/PROGRESS.md"];
  }
  const ok = spawnSync("node",[script,...okArgs],{cwd:root,encoding:"utf8"});
  if (messageFile) fs.rmSync(messageFile, { force: true });
  if (ok.status !== 0) throw new Error(rule+" failed on real repository\n"+ok.stderr);
  const fixture = path.join(fixtureRoot,fixtureNames.get(rule));
  const bad = spawnSync("node",[script,"--target",fixture],{cwd:root,encoding:"utf8"});
  if (bad.status === 0) throw new Error(rule+" fixture did not fail");
}
console.log("check-harness: 10 rules and fixtures passed");
