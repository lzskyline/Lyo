import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const run = (command: string, args: string[]) =>
  spawnSync(command, args, { cwd: root, encoding: "utf8" });
const output = (command: string, args: string[]) => {
  const result = run(command, args);
  return { ...result, text: result.stdout + result.stderr };
};

describe("F-001 harness acceptance", () => {
  it("AC-001-01 doctor and status contracts", () => {
    const doctor = output("node", ["scripts/harness/doctor.mjs"]);
    const status = output("node", ["scripts/harness/status.mjs"]);
    expect(doctor.status).toBe(0);
    expect(status.status).toBe(0);
    expect(status.text).toContain("F-001");
    expect(status.text).toContain("phase:");
    expect(status.text).toContain("ready:");
  });

  it("AC-001-02 schema generation is deterministic", () => {
    const result = output("node", ["scripts/harness/check-doc-schema.mjs"]);
    expect(result.status).toBe(0);
    const schema = JSON.parse(
      fs.readFileSync(
        path.join(root, "packages/doc-schema/schema.json"),
        "utf8",
      ),
    );
    expect(schema.schema_version).toBe(1);
    expect(schema.nodes.unknown_block).toBeDefined();
    expect(schema.semantic_colors).toContain("blue");
    expect(
      fs.readFileSync(
        path.join(root, "packages/doc-schema/src/generated/schema.ts"),
        "utf8",
      ),
    ).toContain("unknown_block");
  });

  it("AC-001-03 token generation covers themes", () => {
    const result = output("node", ["scripts/harness/check-doc-schema.mjs"]);
    expect(result.status).toBe(0);
    const css = fs.readFileSync(
      path.join(root, "packages/design-tokens/src/generated/tokens.css"),
      "utf8",
    );
    const ts = fs.readFileSync(
      path.join(root, "packages/design-tokens/src/generated/tokens.ts"),
      "utf8",
    );
    const typ = fs.readFileSync(
      path.join(root, "packages/design-tokens/src/generated/tokens.typ"),
      "utf8",
    );
    for (const text of [css, ts, typ]) {
      expect(text).toContain("semantic-blue-text");
      expect(text).toContain("font-size-body");
      expect(text).toContain("line-height-body");
    }
    expect(css).toContain('[data-theme="dark"]');
    expect(ts).toContain("darkTokens");
    expect(typ).toContain("lyo-dark-semantic-blue-text");
  });

  it("AC-001-04 bindings generation is deterministic", () => {
    const bindings = fs.readFileSync(
      path.join(root, "packages/bindings/src/generated/bindings.ts"),
      "utf8",
    );
    expect(bindings).toContain("HealthResponse");
    expect(bindings).toContain("healthPing");
    const result = output("node", ["scripts/harness/check-bindings.mjs"]);
    expect(result.status).toBe(0);
  });

  it("AC-001-05 every guard has a must-fail fixture", () => {
    const result = output("node", ["scripts/harness/check-harness.mjs"]);
    expect(result.status).toBe(0);
    expect(result.text).toContain("10 rules");
    expect(
      fs.readdirSync(path.join(root, "tests/fixtures/harness/must-fail")),
    ).toHaveLength(10);
  });

  it("AC-001-06 check and test commands are defined", () => {
    const justfile = fs.readFileSync(path.join(root, "justfile"), "utf8");
    for (const command of [
      "doctor:",
      "status:",
      "check:",
      "check-harness:",
      "test:",
      "verify:",
      "nightly:",
    ])
      expect(justfile).toContain(command);
    expect(justfile).toMatch(/tsc\s+--noEmit/);
  });

  it("AC-001-07 commit hook enforces trailers", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "lyo-commit-"));
    fs.mkdirSync(path.join(fixture, "commit-msg"), { recursive: true });
    const message = path.join(fixture, "commit-msg/message.txt");
    const check = (contents: string, staged = "packages/ui/src/index.ts") => {
      fs.writeFileSync(message, contents);
      return run("node", [
        "scripts/harness/check-commit-msg.mjs",
        "--target",
        fixture,
        "--staged-files",
        staged,
      ]);
    };
    expect(
      check(
        "feat: valid\n\nFeature: F-001\nExecutor: codex/icodeproxy/gpt-6.2-sol\n",
      ).status,
    ).toBe(0);
    expect(
      check("feat: invalid\n\nExecutor: codex/icodeproxy/gpt-6.2-sol\n").status,
    ).not.toBe(0);
    expect(check("feat: invalid\n\nFeature: F-001\n").status).not.toBe(0);
    expect(
      check("feat: invalid\n\nFeature: F-001\nExecutor: none\n").status,
    ).not.toBe(0);
    expect(
      check(
        "feat: invalid\n\nFeature: F-001\nExecutor: codex/icodeproxy/gpt-6.2-sol\n",
        "crates/lyo-core/src/storage.rs",
      ).status,
    ).not.toBe(0);
    fs.rmSync(fixture, { recursive: true, force: true });
  });
});

describe("repository layout", () => {
  it("keeps fixtures and release output out of the legacy directories", () => {
    expect(fs.existsSync(path.join(root, "fixtures"))).toBe(false);
    expect(fs.existsSync(path.join(root, "scripts/harness/fixtures"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(root, ".lyo-tmp"))).toBe(false);
  });

  it("writes macOS releases under dist/mac", () => {
    const releaseScript = fs.readFileSync(
      path.join(root, "scripts/release-mac.mjs"),
      "utf8",
    );
    expect(releaseScript).toMatch(/join\(process\.cwd\(\), "dist", "mac"\)/);
    expect(releaseScript).not.toContain(".lyo-tmp");
  });
});
