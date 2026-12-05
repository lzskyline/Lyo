import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const dist = path.join(root, "apps", "lyo-app", "dist");
const megabyte = 1024 * 1024;
if (!fs.existsSync(dist)) {
  console.error(`dist-size: ${path.relative(root, dist)} does not exist. Build the app first.`);
  process.exit(1);
}

const entries = [];
function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(file);
    else entries.push({ file, bytes: fs.statSync(file).size });
  }
}
walk(dist);
const total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
const largest = [...entries].sort((left, right) => right.bytes - left.bytes).slice(0, 10);
console.log(`dist-size: ${(total / megabyte).toFixed(2)} MiB / 40.00 MiB`);
console.log("largest files:");
for (const entry of largest) console.log(`  ${(entry.bytes / megabyte).toFixed(2)} MiB ${path.relative(root, entry.file)}`);
for (const entry of entries.filter((item) => item.bytes > 3 * megabyte)) {
  console.warn(`dist-size: warning chunk exceeds 3 MiB: ${(entry.bytes / megabyte).toFixed(2)} MiB ${path.relative(root, entry.file)}`);
}
if (total > 40 * megabyte) {
  console.error(`dist-size: total ${(total / megabyte).toFixed(2)} MiB exceeds 40.00 MiB`);
  process.exit(1);
}
