import { cp, mkdtemp, rm, mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import net from "node:net";
import { shouldSkipRecovery } from "./harness/platform.mjs";

const root = process.cwd();
if (shouldSkipRecovery(process.platform)) {
  console.log(`verify-recovery: skipped on ${process.platform}, requires Unix shell tooling`);
  process.exit(0);
}
const run = (command, args, env = {}) => {
  const result = spawnSync(command, args, {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "command failed").trim();
    throw new Error(`${command} failed: ${detail.slice(0, 240)}`);
  }
  return result.stdout.trim();
};

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });

const waitForPort = (port) =>
  new Promise((resolve, reject) => {
    const deadline = Date.now() + 10_000;
    const probe = () => {
      const socket = net.connect(port, "127.0.0.1");
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() > deadline) reject(new Error("rclone WebDAV did not start"));
        else setTimeout(probe, 100);
      });
    };
    probe();
  });

const readBlobManifest = async (blobsRoot) => {
  const entries = [];
  const visit = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
        continue;
      }
      if (!entry.isFile()) throw new Error(`unexpected CAS entry: ${path}`);
      if (!/^[a-f0-9]{64}$/.test(entry.name)) throw new Error(`invalid CAS blob name: ${path}`);
      const bytes = await readFile(path);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (sha256 !== entry.name) throw new Error(`CAS blob hash mismatch: ${path}`);
      entries.push(`${sha256}:${bytes.length}`);
    }
  };
  await visit(blobsRoot);
  return entries.sort().join("\n");
};

const binary = join(root, "target", "debug", "lyo-sync-server");
let workspace;
let rclone;
try {
  if (spawnSync(binary, ["--help"], { stdio: "ignore" }).status !== 0) {
    run("cargo", ["build", "-p", "lyo-sync-server"]);
  }
  workspace = await mkdtemp(join(tmpdir(), "lyo-recovery-"));
  const dataDir = join(workspace, "data");
  const fixtureRoot = join(workspace, "fixture");
  const sourceBlobsRoot = join(workspace, "source-blobs");
  const mirrorDir = join(workspace, "mirror");
  const restoreDir = join(workspace, "restore");
  const configDir = join(workspace, "rclone");
  await mkdir(dataDir, { recursive: true });
  await mkdir(join(dataDir, "blobs"), { recursive: true });
  await mkdir(join(fixtureRoot, "项目", "子目录"), { recursive: true });
  await mkdir(join(fixtureRoot, "项目", "assets"), { recursive: true });
  await mkdir(sourceBlobsRoot, { recursive: true });
  await mkdir(mirrorDir, { recursive: true });
  await mkdir(restoreDir, { recursive: true });
  await mkdir(configDir, { recursive: true });
  const port = await freePort();
  const webdavUrl = ["http", "://127.0.0.1:", String(port), "/"].join("");
  const configPath = join(configDir, "rclone.conf");
  const obscuredPassword = run("rclone", ["obscure", "recovery"]);
  await writeFile(configPath, `[webdav]\ntype = webdav\nurl = ${webdavUrl}\nuser = recovery\npass = ${obscuredPassword}\nvendor = other\n`);
  rclone = spawn("rclone", ["serve", "webdav", workspace, "--addr", `127.0.0.1:${port}`, "--user", "recovery", "--pass", "recovery", "--config", configPath], { stdio: "ignore" });
  await waitForPort(port);
  const env = {
    LYO_SERVER_BIN: binary,
    LYO_SERVER_DATA_DIR: dataDir,
    RESTIC_REPOSITORY: "rclone:webdav:/restic",
    RESTIC_PASSWORD: "recovery-password",
    LYO_RCLONE_MIRROR_REMOTE: "webdav:/mirror",
    LYO_RCLONE_BACKUP_DIR: "webdav:/mirror-history",
    RCLONE_CONFIG: configPath,
  };
  run(binary, ["--data-dir", dataDir, "account", "register", "--username", "recovery"]);
  await writeFile(
    join(fixtureRoot, "项目", "首页.md"),
    "# 中文首页\n\n这是恢复演练的中文内容。\n\n[附件](assets/附件.bin)\n",
  );
  await writeFile(
    join(fixtureRoot, "项目", "assets", "附件.bin"),
    Buffer.from([0x4c, 0x79, 0x6f, 0x00, 0x01, 0x02, 0xfe, 0xff]),
  );
  await writeFile(
    join(fixtureRoot, "项目", "子目录", "记录.md"),
    "# 嵌套记录\n\n第二份中文 Markdown 文件用于验证镜像恢复。\n",
  );
  run(binary, [
    "--data-dir",
    dataDir,
    "recovery-fixture",
    "--markdown-root",
    fixtureRoot,
    "--source-blobs-root",
    sourceBlobsRoot,
  ]);
  const beforeDb = join(dataDir, "server.db");
  const beforePages = run("sqlite3", [beforeDb, "SELECT COUNT(*) FROM updates;"]);
  const beforeBlobs = run("sqlite3", [beforeDb, "SELECT sha256||':'||size FROM blobs ORDER BY sha256;"]);
  const beforeCas = await readBlobManifest(join(dataDir, "blobs"));
  run("restic", ["-r", env.RESTIC_REPOSITORY, "init"], env);
  run("deploy/scripts/backup.sh", [], env);
  const before = run(binary, ["--data-dir", dataDir, "health", "--verify-blobs"]);
  const beforeHealth = JSON.parse(before);
  if (!beforeHealth.ok) throw new Error("pre-disaster health check failed");
  await rm(dataDir, { recursive: true, force: true });
  await rm(mirrorDir, { recursive: true, force: true });
  run("restic", ["-r", env.RESTIC_REPOSITORY, "snapshots"], env);
  run("restic", ["-r", env.RESTIC_REPOSITORY, "restore", "latest", "--target", restoreDir], env);
  const restoredPath = run("find", [restoreDir, "-type", "f", "-name", "*.db", "-print", "-quit"]);
  const restoredDb = restoredPath || null;
  if (!restoredDb) throw new Error("restored SQLite snapshot was not found");
  run("sqlite3", [restoredDb, "PRAGMA integrity_check;"]);
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "server.db"), await readFile(restoredDb));
  const restoredBlobs = run("find", [restoreDir, "-type", "d", "-name", "blobs", "-print", "-quit"]);
  if (restoredBlobs) await cp(restoredBlobs, join(dataDir, "blobs"), { recursive: true });
  const afterPages = run("sqlite3", [join(dataDir, "server.db"), "SELECT COUNT(*) FROM updates;"]);
  const afterBlobs = run("sqlite3", [join(dataDir, "server.db"), "SELECT sha256||':'||size FROM blobs ORDER BY sha256;"]);
  const afterCas = await readBlobManifest(join(dataDir, "blobs"));
  if (beforePages !== afterPages || beforeBlobs !== afterBlobs || beforeCas !== afterCas) {
    throw new Error("restored metadata or CAS blobs differ from the disaster snapshot");
  }
  run(binary, ["--data-dir", dataDir, "health", "--verify-blobs"]);
  run(binary, ["--data-dir", dataDir, "backup-mirror", "--output", mirrorDir]);
  const mirrorFiles = run("find", [mirrorDir, "-type", "f", "-print"]);
  if (mirrorFiles.includes(".tmp-")) throw new Error("mirror contains an unfinished temporary file");
  const mirroredContent = await Promise.all(
    mirrorFiles
      .split("\n")
      .filter(Boolean)
      .map((path) => readFile(path, "utf8")),
  );
  if (!mirroredContent.some((content) => /中文|恢复演练|嵌套记录/.test(content))) {
    throw new Error("mirror does not contain the Chinese fixture content");
  }
  const remoteMirrorDir = join(workspace, "remote-mirror-check");
  await mkdir(remoteMirrorDir, { recursive: true });
  run("rclone", ["copy", "webdav:/mirror", remoteMirrorDir], { ...env, RCLONE_CONFIG: configPath });
  const remoteMirrorFiles = run("find", [remoteMirrorDir, "-type", "f", "-print"])
    .split("\n")
    .filter(Boolean);
  const remoteMirroredContent = await Promise.all(
    remoteMirrorFiles.map((path) => readFile(path, "utf8")),
  );
  if (!remoteMirroredContent.some((content) => /中文|恢复演练|嵌套记录/.test(content))) {
    throw new Error("remote WebDAV mirror does not contain the Chinese fixture content");
  }
  console.log(JSON.stringify({ status: "ok", checks: ["restic", "sqlite", "health", "mirror"] }));
} finally {
  if (rclone && !rclone.killed) rclone.kill("SIGTERM");
  if (workspace) await rm(workspace, { recursive: true, force: true });
}
