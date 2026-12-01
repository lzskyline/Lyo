import fs from "node:fs";
import path from "node:path";
import { targetArg, files, fail } from "./common.mjs";
const root = targetArg();
for (const link of ["CLAUDE.md", "GEMINI.md", ".github/copilot-instructions.md"]) {
  const file = path.join(root, link);
  if (!fs.existsSync(file) || !fs.lstatSync(file).isSymbolicLink() || fs.readlinkSync(file) !== (link.includes("/") ? "../AGENTS.md" : "AGENTS.md")) fail("invalid agent link " + link);
}
const rootAgents = path.join(root, "AGENTS.md");
if (fs.existsSync(rootAgents) && fs.readFileSync(rootAgents, "utf8").split(/\r?\n/).length > 150) fail("root AGENTS.md too long");
for (const file of files(root, [".md"]).filter((candidate) => path.basename(candidate) === "AGENTS.md" && candidate !== rootAgents)) {
  if (fs.readFileSync(file, "utf8").split(/\r?\n/).length > 120) fail("subdirectory AGENTS.md too long: " + file);
}
console.log("check-agents: ok");
