import { readFile, writeFile } from "node:fs/promises";
import { Resvg } from "@resvg/resvg-js";

const icons = new URL("../apps/lyo-app/src-tauri/icons/", import.meta.url);
const svg = await readFile(new URL("source/lyo-icon.svg", icons));
for (const [name, size] of [
  ["icon.png", 1024],
  ["128x128.png", 128],
  ["32x32.png", 32],
]) {
  const rendered = new Resvg(svg, {
    fitTo: { mode: "width", value: size },
  }).render();
  if (rendered.width !== size || rendered.height !== size) {
    throw new Error(`Unexpected dimensions for ${name}`);
  }
  await writeFile(new URL(name, icons), rendered.asPng());
}
