import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { targetArg, fail } from "./common.mjs";
const args = process.argv.slice(2);
const root = targetArg(args);
const stagedIndex = args.indexOf("--staged-files");
let stagedFiles = [];
if (stagedIndex >= 0) {
  for (let index = stagedIndex + 1; index < args.length && !args[index].startsWith("--"); index += 1) stagedFiles.push(args[index]);
} else if (process.env.STAGED_FILES) stagedFiles = process.env.STAGED_FILES.split(/\s+/).filter(Boolean);
else if (root === process.cwd()) {
  try { stagedFiles = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: root, encoding: "utf8" }).split(/\r?\n/).filter(Boolean); } catch { stagedFiles = []; }
}
const valueIndexes = new Set();
for (const flag of ["--target", "--staged-files"]) {
  const index = args.indexOf(flag);
  if (index >= 0 && flag === "--target") valueIndexes.add(index + 1);
}
const stagedValues = new Set(stagedFiles);
const explicitMessage = args.find((arg, index) => !arg.startsWith("--") && !valueIndexes.has(index) && !stagedValues.has(arg));
const candidates = explicitMessage ? [path.resolve(root, explicitMessage)] : [path.join(root, ".git/COMMIT_EDITMSG"), path.join(root, "commit-msg/message.txt")];
const file = candidates.find((candidate) => fs.existsSync(candidate));
if (!file) fail("commit message missing");
const message = fs.readFileSync(file, "utf8");
if (!/^(feat|fix|docs|refactor|test|chore|build|ci|perf|revert)(\([^)]+\))?!?: .+/.test(message.trim())) fail("invalid Conventional Commit");
if (!/^Feature:\s*\S+/m.test(message)) fail("missing Feature trailer");
const executor = message.match(/^Executor:\s*(\S.*)$/m)?.[1]?.trim();
if (!executor) fail("missing Executor trailer");
const codePath = /^(crates\/|packages\/|apps\/|tests\/|scripts\/|spikes\/|justfile$|Cargo\.toml$|package\.json$)/;
if (stagedFiles.some((filePath) => codePath.test(filePath)) && !/^(codex\/icodeproxy\/gpt-6\.2-sol|acpRegistry_github_copilot\/gpt-6\.2-sol)$/.test(executor)) fail("code changes require GPT-6.2 Sol Executor");
const highRisk = /^(crates\/lyo-core\/src\/(storage|sync|crdt)|crates\/lyo-sync-|packages\/doc-schema|.*migration)/;
if (stagedFiles.some((filePath) => highRisk.test(filePath)) && !/^Risk-Review:\s*\S+/m.test(message)) fail("high-risk changes require Risk-Review");
console.log("check-commit-msg: ok");
