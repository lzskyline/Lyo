import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

export function planWindowsRelease({ root }) {
  const blockers = [];
  const warnings = [];
  let version = "0.0.0";
  const icon = path.join(root, "apps/lyo-app/src-tauri/icons/icon.ico");
  if (!fs.existsSync(icon)) blockers.push("生成 apps/lyo-app/src-tauri/icons/icon.ico 后重试");
  const config = path.join(root, "apps/lyo-app/src-tauri/tauri.conf.json");
  try {
    const value = JSON.parse(fs.readFileSync(config, "utf8"));
    version = value.version ?? version;
    if (!value.bundle?.windows) blockers.push("在 tauri.conf.json 中配置 bundle.windows");
    // Installing bundles stay off until a Windows release enables them, so the
    // planner must not look ready while only the portable layout can be built.
    if (value.bundle?.active !== true)
      warnings.push(
        "bundle.active 为 false：NSIS/MSI 需在 Windows 上用 Tauri CLI（--bundles nsis,msi）产出，见 spec 014 §8 W3",
      );
  } catch {
    blockers.push("修复 tauri.conf.json 后重试");
  }
  const artifacts = [
    path.join(root, `target/release/bundle/nsis/Lyo_${version}_x64-setup.exe`),
    path.join(root, `target/release/bundle/msi/Lyo_${version}_x64_en-US.msi`),
  ];
  return { blockers, warnings, artifacts };
}

function run(command, args, root) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed`);
}

function main() {
  const root = process.cwd();
  if (process.argv.includes("--plan")) {
    const plan = planWindowsRelease({ root });
    console.log(JSON.stringify(plan, null, 2));
    if (plan.blockers.length) process.exitCode = 1;
    return;
  }
  if (process.platform !== "win32") {
    console.error(`release-win: 必须在 Windows 上运行（当前平台 ${process.platform}）`);
    process.exitCode = 1;
    return;
  }
  const plan = planWindowsRelease({ root });
  if (plan.blockers.length) throw new Error(plan.blockers.join("; "));
  run("pnpm", ["--filter", "@lyo/app", "build"], root);
  run("cargo", ["build", "--release", "-p", "lyo-app"], root);
  run("cargo", ["build", "--release", "-p", "lyo-sync-server"], root);

  const output = path.join(root, "dist", "win", "Lyo");
  fs.rmSync(path.join(root, "dist", "win"), { recursive: true, force: true });
  fs.mkdirSync(output, { recursive: true });
  const appBinary = path.join(root, "target", "release", "lyo-app.exe");
  const serverBinary = path.join(root, "target", "release", "lyo-sync-server.exe");
  for (const binary of [appBinary, serverBinary]) {
    if (!fs.existsSync(binary)) throw new Error(`release-win: missing build output ${binary}`);
  }
  fs.copyFileSync(appBinary, path.join(output, "lyo-app.exe"));
  fs.copyFileSync(serverBinary, path.join(output, "lyo-sync-server.exe"));
  const icon = path.join(root, "apps/lyo-app/src-tauri/icons/icon.ico");
  if (fs.existsSync(icon)) fs.copyFileSync(icon, path.join(output, "icon.ico"));
  const bytes = fs.readFileSync(appBinary);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const config = JSON.parse(fs.readFileSync(path.join(root, "apps/lyo-app/src-tauri/tauri.conf.json"), "utf8"));
  const manifest = {
    version: config.version,
    sha256,
    signature: null,
    published_at: Date.now(),
    url: `https://sync.lyo.local/updates/Lyo-${config.version}-win-x64.zip`,
  };
  fs.writeFileSync(path.join(root, "dist", "win", "updates-latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log("NSIS/MSI 需在 Windows 上用 Tauri CLI 产出，见 spec 014 §8 W3");
  console.log(`release-win: assembled at ${output}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
