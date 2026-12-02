import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const run = (command, args) => {
  const result = spawnSync(command, args, { cwd: process.cwd(), encoding: "utf8", stdio: "inherit" });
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
await rm(root, { recursive: true, force: true });
await mkdir(join(contents, "MacOS"), { recursive: true });
await mkdir(join(contents, "Resources"), { recursive: true });
await cp(join(process.cwd(), "target", "release", "lyo-app"), join(contents, "MacOS", "lyo-app"));
await cp(join(process.cwd(), "target", "release", "lyo-sync-server"), join(contents, "Resources", "lyo-sync-server"));
await cp(join(process.cwd(), "apps", "lyo-app", "src-tauri", "icons", "icon.png"), join(contents, "Resources", "icon.png"));
await writeFile(join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>lyo-app</string><key>CFBundleIdentifier</key><string>com.lyo.app</string><key>CFBundleName</key><string>Lyo</string><key>CFBundleVersion</key><string>0.1.0</string><key>CFBundleShortVersionString</key><string>0.1.0</string></dict></plist>
`);
run("codesign", ["--force", "--deep", "--sign", "-", app]);
run("codesign", ["--verify", "--deep", "--strict", app]);
const bytes = await readFile(join(contents, "MacOS", "lyo-app"));
const sha256 = createHash("sha256").update(bytes).digest("hex");
await writeFile(join(root, "updates-latest.json"), `${JSON.stringify({ version: "0.1.0", sha256, signature: null, published_at: Date.now(), url: "https://sync.lyo.local/updates/Lyo-0.1.0-mac-arm64.tar.gz" }, null, 2)}\n`);
console.log(`release assembled at ${app}`);
