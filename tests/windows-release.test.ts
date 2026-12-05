import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  detectPlatform,
  isMacPlatform,
  isWindowsPlatform,
} from "../packages/ui/src/platform";
import { acceptsAgentCopy } from "../scripts/harness/check-agents.mjs";
import {
  commandLookupArgs,
  defaultChromePath,
  lookupCommand,
  shouldSkipRecovery,
} from "../scripts/harness/platform.mjs";
import { planWindowsRelease } from "../scripts/release-win.mjs";

const root = process.cwd();

describe("F-014 Windows release", () => {
  it("AC-014-01 keeps the base CSP strict and adds the Windows wasm exception", () => {
    const base = JSON.parse(
      fs.readFileSync(
        path.join(root, "apps/lyo-app/src-tauri/tauri.conf.json"),
        "utf8",
      ),
    );
    const windows = JSON.parse(
      fs.readFileSync(
        path.join(root, "apps/lyo-app/src-tauri/tauri.windows.conf.json"),
        "utf8",
      ),
    );
    expect(base.app.security.csp).not.toContain("unsafe-eval");
    expect(windows.app.security.csp).toContain(
      "script-src 'self' 'wasm-unsafe-eval'",
    );
    for (const token of [
      "ipc:",
      "https://sync.lyo.local",
      "https://koofr.eu",
      "blob:",
      "data:",
    ])
      expect(windows.app.security.csp).toContain(token);
    expect(JSON.stringify(windows)).not.toMatch(
      /titleBarStyle|hiddenTitle|trafficLightPosition/,
    );
  });

  it("AC-014-02 detects platform in documented precedence order", () => {
    expect(
      detectPlatform({
        userAgentData: { platform: "Windows" },
        platform: "MacIntel",
        userAgent: "Linux",
      }),
    ).toBe("windows");
    expect(detectPlatform({ platform: "MacIntel", userAgent: "Linux" })).toBe(
      "macos",
    );
    expect(detectPlatform({ userAgent: "X11; Linux x86_64" })).toBe("linux");
    expect(detectPlatform({})).toBe("unknown");
    expect(isWindowsPlatform("windows")).toBe(true);
    expect(isMacPlatform("macos")).toBe(true);
  });

  it("AC-014-06 fails fast with an actionable icon blocker and plans installers when complete", () => {
    const missing = planWindowsRelease({ root });
    expect(missing.blockers.join(" ")).toContain("icon.ico");
    expect(missing.warnings.join(" ")).toContain("bundle.active");
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "lyo-win-release-"));
    try {
      fs.mkdirSync(path.join(fixture, "apps/lyo-app/src-tauri/icons"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(fixture, "apps/lyo-app/src-tauri"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(fixture, "apps/lyo-app/src-tauri/icons/icon.ico"),
        "ico",
      );
      fs.writeFileSync(
        path.join(fixture, "apps/lyo-app/src-tauri/tauri.conf.json"),
        JSON.stringify({
          version: "1.2.3",
          bundle: { active: true, windows: {} },
        }),
      );
      const complete = planWindowsRelease({ root: fixture });
      expect(complete.blockers).toEqual([]);
      expect(complete.warnings).toEqual([]);
      expect(
        complete.artifacts.some((entry) =>
          entry.endsWith("Lyo_1.2.3_x64-setup.exe"),
        ),
      ).toBe(true);
      expect(
        complete.artifacts.some((entry) =>
          entry.endsWith("Lyo_1.2.3_x64_en-US.msi"),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("AC-014-06 imports the release planner without running it", async () => {
    const module = await import("../scripts/release-win.mjs");
    expect(typeof module.planWindowsRelease).toBe("function");
  });

  it("AC-014-06 refuses to run the Windows release off Windows", () => {
    if (process.platform === "win32") return;
    const result = spawnSync(process.execPath, ["scripts/release-win.mjs"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}\n${result.stderr}`).toContain(
      "必须在 Windows 上运行",
    );
  });

  it("AC-014-05 uses injected platform contracts for the Windows harness branches", () => {
    expect(lookupCommand("win32")).toBe("where");
    expect(commandLookupArgs("cargo")).toEqual(["cargo"]);
    expect(lookupCommand("darwin")).toBe("which");
    expect(defaultChromePath("win32")).toContain("chrome.exe");
    expect(defaultChromePath("darwin")).toContain("Google Chrome.app");
    expect(shouldSkipRecovery("win32")).toBe(true);
    expect(shouldSkipRecovery("darwin")).toBe(false);
  });

  it("AC-014-05 accepts Windows git link-target copies and rejects unrelated text", () => {
    expect(
      acceptsAgentCopy(
        "win32",
        "../AGENTS.md\n",
        "full agents",
        "../AGENTS.md",
      ),
    ).toBe(true);
    expect(
      acceptsAgentCopy("win32", "other.md", "full agents", "../AGENTS.md"),
    ).toBe(false);
  });

  it("AC-014-07 preserves the Windows continuation checklist", () => {
    const spec = fs.readFileSync(
      path.join(root, "docs/specs/014-windows-release.md"),
      "utf8",
    );
    expect(spec).toContain("## 8. Windows 端续做清单");
    for (const item of [
      "编译/链接",
      "icon.ico",
      "NSIS/WiX",
      "真机冒烟",
      "门禁实跑",
      "canonicalize",
      "ACL",
      "WebView2",
    ])
      expect(spec).toContain(item);
  });
});
