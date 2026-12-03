import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const run = (command, args) => {
  const result = spawnSync(command, args, { cwd: process.cwd(), encoding: "utf8", stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed`);
};

const target = process.argv[2] ?? "mac";
if (target !== "mac") throw new Error("only mac release is supported");
run("pnpm", ["--filter", "@lyo/app", "build"]);
run("cargo", ["build", "--release", "-p", "lyo-app"]);
run("cargo", ["build", "--release", "-p", "lyo-sync-server"]);

const root = join(process.cwd(), ".lyo-tmp", "release", "mac");
const app = join(root, "Lyo.app");
const contents = join(app, "Contents");
const resources = join(contents, "Resources");
await rm(root, { recursive: true, force: true });
await mkdir(join(contents, "MacOS"), { recursive: true });
await mkdir(resources, { recursive: true });
await cp(join(process.cwd(), "target", "release", "lyo-app"), join(contents, "MacOS", "lyo-app"));
await cp(join(process.cwd(), "target", "release", "lyo-sync-server"), join(resources, "lyo-sync-server"));
const iconSource = join(process.cwd(), "apps", "lyo-app", "src-tauri", "icons", "icon.png");
await cp(iconSource, join(resources, "icon.png"));
const iconset = join(root, "AppIcon.iconset");
let iconFile = "icon.png";
try {
  await mkdir(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = String(size * scale);
      const name = `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`;
      run("sips", ["-z", pixels, pixels, iconSource, "--out", join(iconset, name)]);
    }
  }
  run("iconutil", ["--convert", "icns", "--output", join(resources, "AppIcon.icns"), iconset]);
  iconFile = "AppIcon";
} catch (error) {
  if (error.code !== "ENOENT" || !["sips", "iconutil"].includes(error.path)) throw error;
  console.warn("sips/iconutil unavailable, retaining icon.png");
} finally {
  await rm(iconset, { recursive: true, force: true });
}
await writeFile(join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>lyo-app</string>
<key>CFBundleIdentifier</key><string>com.lyo.app</string>
<key>CFBundleName</key><string>Lyo</string>
<key>CFBundleDisplayName</key><string>Lyo</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleIconFile</key><string>${iconFile}</string>
<key>CFBundleVersion</key><string>0.1.0</string>
<key>CFBundleShortVersionString</key><string>0.1.0</string>
<key>NSHighResolutionCapable</key><true/>
<key>LSMinimumSystemVersion</key><string>12.0</string>
</dict></plist>
`);
if (process.platform === "darwin") {
  run("codesign", ["--force", "--deep", "--sign", "-", app]);
  run("codesign", ["--verify", "--deep", "--strict", app]);
}
const bytes = await readFile(join(contents, "MacOS", "lyo-app"));
const sha256 = createHash("sha256").update(bytes).digest("hex");
await writeFile(join(root, "updates-latest.json"), `${JSON.stringify({ version: "0.1.0", sha256, signature: null, published_at: Date.now(), url: "https://sync.lyo.local/updates/Lyo-0.1.0-mac-arm64.tar.gz" }, null, 2)}\n`);
console.log(`release assembled at ${app}`);
