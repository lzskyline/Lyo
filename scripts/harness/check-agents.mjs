import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { targetArg, files, fail } from "./common.mjs";

export function acceptsAgentCopy(platform, content, agentsText, expectedTarget) {
  return platform === "win32" && (content === agentsText || content.trim() === expectedTarget);
}

function main() {
  const root = targetArg();
  const agentsText = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8");
  for (const link of ["CLAUDE.md", "GEMINI.md", ".github/copilot-instructions.md"]) {
    const file = path.join(root, link);
    const expectedTarget = link.includes("/") ? "../AGENTS.md" : "AGENTS.md";
    const valid = fs.existsSync(file) && (fs.lstatSync(file).isSymbolicLink()
      ? fs.readlinkSync(file) === expectedTarget
      : acceptsAgentCopy(process.platform, fs.readFileSync(file, "utf8"), agentsText, expectedTarget));
    if (!valid) fail("invalid agent link " + link);
  }
  const rootAgents = path.join(root, "AGENTS.md");
  if (fs.existsSync(rootAgents) && fs.readFileSync(rootAgents, "utf8").split(/\r?\n/).length > 150) fail("root AGENTS.md too long");
  for (const file of files(root, [".md"]).filter((candidate) => path.basename(candidate) === "AGENTS.md" && candidate !== rootAgents)) {
    if (fs.readFileSync(file, "utf8").split(/\r?\n/).length > 120) fail("subdirectory AGENTS.md too long: " + file);
  }
  console.log("check-agents: ok");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
