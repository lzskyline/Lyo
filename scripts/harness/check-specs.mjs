import fs from "node:fs";
import path from "node:path";
import { targetArg, files, fail } from "./common.mjs";
const root = targetArg();
const featuresPath = path.join(root, "docs/roadmap/features.json");
const specsRoot = path.join(root, "docs/specs");
if (!fs.existsSync(featuresPath)) fail("features.json missing");
if (!fs.existsSync(specsRoot)) fail("docs/specs missing");
const roadmap = JSON.parse(fs.readFileSync(featuresPath, "utf8"));
const featureById = new Map(roadmap.features.map((feature) => [feature.id, feature]));
const specFiles = files(specsRoot, [".md"]).filter((file) => /^\d{3}-/.test(path.basename(file)));
const specAc = new Map();
for (const file of specFiles) {
  const text = fs.readFileSync(file, "utf8");
  const featureId = text.match(/\*\*Feature\*\*:\s*`?([A-Z]-\d+)`?/)?.[1];
  if (!featureId || !featureById.has(featureId)) fail(`spec has unknown feature: ${file}`);
  const ids = new Set([...text.matchAll(/AC-\d{3}-\d{2}/g)].map((match) => match[0]));
  specAc.set(featureId, { file, ids });
  const feature = featureById.get(featureId);
  for (const acceptance of feature.acceptance ?? []) if (!ids.has(acceptance)) fail(`${featureId} references missing ${acceptance}`);
  for (const acceptance of ids) if (!(feature.acceptance ?? []).includes(acceptance)) fail(`${file} contains orphan ${acceptance}`);
}
for (const feature of roadmap.features) if (feature.spec && fs.existsSync(path.join(root, feature.spec)) && !specAc.has(feature.id)) fail(`${feature.id} spec was not parsed`);
const testFiles = files(root, [".ts", ".tsx", ".rs"])
  .filter((file) => !file.includes(`${path.sep}docs${path.sep}`) && !file.includes(`${path.sep}scripts${path.sep}harness${path.sep}`))
  .filter((file) => !file.includes(`${path.sep}tests${path.sep}fixtures${path.sep}`))
  .filter((file) => {
    if (file.includes(`${path.sep}tests${path.sep}`) || file.endsWith(".test.ts") || file.endsWith(".test.tsx")) return true;
    return file.includes(`${path.sep}crates${path.sep}`) && fs.readFileSync(file, "utf8").includes("#[cfg(test)]");
  });
const tests = testFiles.map((file) => fs.readFileSync(file, "utf8")).join("\n");
const verifyIndex = process.argv.indexOf("--verify-ac");
const requestedId = verifyIndex >= 0 ? process.argv[verifyIndex + 1] : undefined;
const requestedFeature = requestedId?.startsWith("F-") ? featureById.get(requestedId) : undefined;
const required = new Set(roadmap.features.filter((feature) => feature.status === "done").flatMap((feature) => feature.acceptance ?? []));
if (requestedId) {
  const requested = requestedFeature?.acceptance ?? [requestedId];
  if (!requested.length || (requestedFeature === undefined && !/^AC-\d{3}-\d{2}$/.test(requestedId))) fail(`unknown acceptance target: ${requestedId}`);
  for (const acceptance of requested) required.add(acceptance);
}
for (const acceptance of required) if (!tests.includes(acceptance)) fail(`no test reference for ${acceptance}`);
console.log("check-specs: ok");
