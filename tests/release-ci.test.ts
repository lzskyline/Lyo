import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const workflow = fs.readFileSync(".github/workflows/release.yml", "utf8");
const config = "apps/lyo-app/src-tauri/tauri.conf.json";
const quarantineCommand =
  "xattr -dr com.apple.quarantine /Applications/Lyo.app";

describe("F-033 GitHub Releases", () => {
  it("AC-033-01 gates the publish job behind verification and all platform builds", () => {
    expect(workflow).toContain("branches: [main]");
    expect(workflow).toContain("tags: ['v*']");
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain(`group: release-\${{ github.ref }}`);
    expect(workflow).toContain("cancel-in-progress: true");
    expect(workflow).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(workflow.match(/contents: write/g)).toHaveLength(1);
    expect(workflow).toMatch(
      /^ {2}publish:\n {4}runs-on: ubuntu-latest\n {4}needs: \[verify, build-mac, build-server-linux, build-win, build-android\]\n.*\n {4}permissions:\n {6}contents: write$/m,
    );
    expect(workflow).toContain("build-win:");
    expect(workflow).toContain("runs-on: windows-latest");
    expect(workflow).toContain("just verify");
    expect(workflow).toContain("just release mac");
    expect(workflow).toContain("cargo build --release -p lyo-sync-server");
  });

  it("AC-015-07 gates publishing on the Android frontend and release diagnosis", () => {
    const job = workflow.slice(
      workflow.indexOf("  build-android:"),
      workflow.indexOf("  publish:"),
    );
    expect(job).toContain("runs-on: ubuntu-latest");
    expect(job).toContain("needs: verify");
    expect(job).toContain("aarch64-linux-android");
    expect(job).toContain("java-version: '21'");
    expect(job).toContain(
      [
        "      - name: Install Android SDK and NDK",
        "        run: |",
        '          export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"',
        "          yes | sdkmanager --licenses >/dev/null || true",
        '          sdkmanager "platforms;android-37" "build-tools;35.0.0" "ndk;27.2.12479018"',
        '          echo "ANDROID_NDK_HOME=$ANDROID_HOME/ndk/27.2.12479018" >> "$GITHUB_ENV"',
      ].join("\n"),
    );
    expect(job).toContain("pnpm install --frozen-lockfile");
    expect(job).toContain("pnpm --filter @lyo/app build");
    expect(job).toContain("node scripts/perf/dist-size.mjs");
    expect(job).toContain("node scripts/release-android.mjs --plan");
  });

  it("AC-033-02 reads the macOS release version from Tauri configuration", () => {
    const releaseScript = fs.readFileSync("scripts/release-mac.mjs", "utf8");
    expect(workflow).toContain(config);
    expect(releaseScript).toContain('"tauri.conf.json"');
    expect(releaseScript).toContain("const { version } = JSON.parse");
    expect(releaseScript).toContain(
      `<key>CFBundleVersion</key><string>\${version}</string>`,
    );
    expect(releaseScript).toContain(
      `<key>CFBundleShortVersionString</key><string>\${version}</string>`,
    );
    expect(releaseScript).toContain("JSON.stringify({ version, sha256");
  });

  it("AC-033-03 allows a CI checkout without hooks and still checks AGENTS links", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "lyo-doctor-ci-"));
    const doctor = path.resolve("scripts/harness/doctor.mjs");
    const runDoctor = (ci: string) =>
      spawnSync(process.execPath, [doctor], {
        cwd: fixture,
        env: { ...process.env, CI: ci },
        encoding: "utf8",
      });
    try {
      fs.writeFileSync(path.join(fixture, "AGENTS.md"), "");
      fs.mkdirSync(path.join(fixture, ".github"));
      for (const name of [
        "CLAUDE.md",
        "GEMINI.md",
        ".github/copilot-instructions.md",
      ]) {
        const target = path.join(fixture, name);
        if (process.platform === "win32")
          fs.copyFileSync(path.join(fixture, "AGENTS.md"), target);
        else fs.symlinkSync(path.join(fixture, "AGENTS.md"), target);
      }
      const localRun = runDoctor("false");
      expect(localRun.status).toBe(1);
      expect(localRun.stdout).toContain("missing hook .git/hooks/pre-commit");
      const ciRun = runDoctor("true");
      expect(ciRun.status, ciRun.stdout + ciRun.stderr).toBe(0);
      expect(ciRun.stdout).toContain("skipping git hooks in CI");
      fs.unlinkSync(path.join(fixture, "CLAUDE.md"));
      const brokenLinkRun = runDoctor("true");
      expect(brokenLinkRun.status).toBe(1);
      expect(brokenLinkRun.stdout).toContain("missing AGENTS link CLAUDE.md");
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("AC-033-04 names the three archives consistently in the publish job", () => {
    const publish = workflow.slice(workflow.indexOf("  publish:"));
    for (const archive of [
      `Lyo-\${VERSION}-mac-arm64.zip`,
      `lyo-sync-server-\${VERSION}-mac-arm64.tar.gz`,
      `lyo-sync-server-\${VERSION}-linux-x86_64.tar.gz`,
    ]) {
      expect(workflow).toContain(`"release/${archive}"`);
      expect(publish).toContain(`"${archive}"`);
      expect(publish).toContain(`"release/${archive}"`);
    }
    expect(publish).toContain("> SHA256SUMS.txt");
    expect(publish).toContain("release/SHA256SUMS.txt");
  });

  it("AC-033-05 documents releases, version tagging, and macOS installation", () => {
    const readme = fs.readFileSync("README.md", "utf8");
    expect(readme).toContain("## 下载与发布");
    expect(readme).toMatch(
      /\[GitHub Releases\]\([^)]*github\.com\/lzskyline\/Lyo\/releases\)/,
    );
    expect(readme).toContain("main-latest");
    expect(readme).toContain(config);
    expect(readme).toContain("git push origin v");
    if (process.platform === "darwin") {
      expect(readme).toContain(quarantineCommand);
      expect(workflow).toContain(quarantineCommand);
    }
  });
});
