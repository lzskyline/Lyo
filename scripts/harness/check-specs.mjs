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
const testSources = testFiles.map((file) => ({ file, text: fs.readFileSync(file, "utf8") }));
const tests = testSources.map(({ text }) => text).join("\n");
const verifyIndex = process.argv.indexOf("--verify-ac");
const strictIndex = process.argv.indexOf("--strict-ac");
const reportAc = process.argv.includes("--report-ac");
const requestedId = verifyIndex >= 0 ? process.argv[verifyIndex + 1] : undefined;
const requestedFeature = requestedId?.startsWith("F-") ? featureById.get(requestedId) : undefined;
const required = new Set(roadmap.features.filter((feature) => feature.status === "done").flatMap((feature) => feature.acceptance ?? []));
if (requestedId) {
  const requested = requestedFeature?.acceptance ?? [requestedId];
  if (!requested.length || (requestedFeature === undefined && !/^AC-\d{3}-\d{2}$/.test(requestedId))) fail(`unknown acceptance target: ${requestedId}`);
  for (const acceptance of requested) required.add(acceptance);
}
const structuredTestIds = strictIndex >= 0
  ? new Set(testSources.flatMap(({ text }) => [...testNameAcIds(text)]))
  : new Set();
for (const acceptance of required) {
  if (!tests.includes(acceptance) && !structuredTestIds.has(acceptance)) {
    fail(`no test reference for ${acceptance}`);
  }
}

function stripComments(source) {
  let output = "";
  let mode = "code";
  let quote = "";
  for (let index = 0; index < source.length; index += 1) {
    const current = source[index];
    const next = source[index + 1];
    if (mode === "line") {
      if (current === "\n") {
        mode = "code";
        output += current;
      } else output += " ";
      continue;
    }
    if (mode === "block") {
      if (current === "*" && next === "/") {
        mode = "code";
        output += "  ";
        index += 1;
      } else output += current === "\n" ? "\n" : " ";
      continue;
    }
    if (quote) {
      output += current;
      if (current === "\\") {
        output += next ?? "";
        index += 1;
      } else if (current === quote) quote = "";
      continue;
    }
    if (current === "/" && next === "/") {
      mode = "line";
      output += "  ";
      index += 1;
    } else if (current === "/" && next === "*") {
      mode = "block";
      output += "  ";
      index += 1;
    } else {
      output += current;
      if (["'", '"', "`"].includes(current)) quote = current;
    }
  }
  return output;
}

function testNameAcIds(source) {
  const code = stripComments(source);
  const ids = new Set();
  for (const match of code.matchAll(/\b(?:it|test|describe)\s*\(\s*(["'`])([\s\S]*?)\1/g)) {
    for (const id of match[2].matchAll(/AC-\d{3}-\d{2}/g)) ids.add(id[0]);
  }
  for (const match of code.matchAll(/\bfn\s+([A-Za-z0-9_]*ac_\d{3}_\d{2}[A-Za-z0-9_]*)/g)) {
    const id = match[1].match(/ac_(\d{3})_(\d{2})/i);
    if (id) ids.add(`AC-${id[1]}-${id[2]}`);
  }
  return ids;
}

if (strictIndex >= 0 || reportAc) {
  const strictTarget = strictIndex >= 0 ? process.argv[strictIndex + 1] : undefined;
  const strictFeature = strictTarget?.startsWith("F-") ? featureById.get(strictTarget) : undefined;
  const requested = strictFeature?.acceptance
    ?? requestedFeature?.acceptance
    ?? (strictTarget?.match(/^AC-\d{3}-\d{2}$/) ? [strictTarget] : undefined)
    ?? (requestedId?.match(/^AC-\d{3}-\d{2}$/) ? [requestedId] : undefined);
  const allAcceptance = requested ?? roadmap.features.flatMap((feature) => feature.acceptance ?? []);
  const realNames = new Set(testSources.flatMap(({ text }) => [...testNameAcIds(text)]));
  const commentOnly = allAcceptance.filter((acceptance) => tests.includes(acceptance) && !realNames.has(acceptance));
  const missingReal = allAcceptance.filter((acceptance) => !realNames.has(acceptance));
  if (strictIndex >= 0 && missingReal.length) {
    fail(`strict AC test-name check failed:\n${missingReal.join("\n")}`);
  }
  if (reportAc) {
    const featureForAcceptance = new Map(roadmap.features.flatMap((feature) => (feature.acceptance ?? []).map((acceptance) => [acceptance, feature.id])));
    console.log(`check-specs: report-ac ${commentOnly.length} comment-only/self-reference ACs`);
    for (const acceptance of commentOnly) console.log(`${featureForAcceptance.get(acceptance) ?? "unknown"} ${acceptance}`);
  }
}
console.log("check-specs: ok");
