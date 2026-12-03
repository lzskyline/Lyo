import fs from "node:fs";
import path from "node:path";
const root = process.cwd();
const data = JSON.parse(fs.readFileSync(path.join(root, "docs/roadmap/features.json"), "utf8"));
const features = data.features ?? [];
const phases = [...new Set(features.map((feature) => feature.phase))];
const done = features.filter((feature) => feature.status === "done");
const active = features.filter((feature) => feature.status === "in_progress");
const ready = features.filter((feature) => feature.status === "todo" && (feature.depends_on ?? []).every((dependency) => features.find((candidate) => candidate.id === dependency)?.status === "done"));
console.log(`phase: ${phases[0] ?? "unknown"}`);
console.log(`completed: ${done.length}/${features.length}`);
console.log(`completed_ids: ${done.length ? done.map((feature) => feature.id).join(", ") : "none"}`);
console.log(`in_progress: ${active.length ? active.map((feature) => feature.id).join(", ") : "none"}`);
console.log(`ready: ${ready.length ? ready.map((feature) => `${feature.id} ${feature.title}`).join(" | ") : "none"}`);
const nightly = path.join(root, "tests/reports/nightly");
if (fs.existsSync(nightly)) {
  const reports = fs.readdirSync(nightly).map((name) => path.join(nightly, name)).filter((file) => fs.statSync(file).isFile()).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  if (reports[0]) console.log(`nightly: ${path.relative(root, reports[0])} ${fs.readFileSync(reports[0], "utf8").trim().split(/\r?\n/, 1)[0]}`);
}
