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

describe("F-047 harness hardening", () => {
  it("AC-047-01 rejects an undefined fallback token with a file and line", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "lyo-token-"));
    fs.mkdirSync(path.join(fixture, "packages/editor"), { recursive: true });
    fs.mkdirSync(path.join(fixture, "packages/design-tokens/src/generated"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(fixture, "packages/editor/editor.css"),
      ".fixture { color: var(--lyo-missing-token, var(--lyo-fg-primary)); }\n",
    );
    fs.writeFileSync(
      path.join(fixture, "packages/design-tokens/src/generated/tokens.css"),
      ":root { --lyo-fg-primary: #000; }\n",
    );
    const result = output("node", [
      "scripts/harness/check-tokens.mjs",
      "--target",
      fixture,
    ]);
    expect(result.status).not.toBe(0);
    expect(result.text).toContain("editor/editor.css:1 --lyo-missing-token");
    fs.rmSync(fixture, { recursive: true, force: true });
  });

  it("AC-047-02 returns a median for repeated samples and supports one sample", async () => {
    const { perfBudget } = await import("./perf-budget");
    const original = process.env.LYO_PERF_BUDGET_SAMPLES;
    process.env.LYO_PERF_BUDGET_SAMPLES = "3";
    expect(perfBudget(50, (sample) => [7, 2, 5][sample])).toBe(5);
    process.env.LYO_PERF_BUDGET_SAMPLES = "1";
    expect(perfBudget(50, () => 9)).toBe(9);
    if (original === undefined) delete process.env.LYO_PERF_BUDGET_SAMPLES;
    else process.env.LYO_PERF_BUDGET_SAMPLES = original;
  });

  it("AC-047-03 distinguishes comments from TypeScript and Rust test names", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "lyo-specs-"));
    fs.mkdirSync(path.join(fixture, "docs/roadmap"), { recursive: true });
    fs.mkdirSync(path.join(fixture, "docs/specs"), { recursive: true });
    fs.mkdirSync(path.join(fixture, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(fixture, "docs/roadmap/features.json"),
      JSON.stringify({
        schema_version: 1,
        features: [
          {
            id: "F-047",
            spec: "docs/specs/047-fixture.md",
            status: "done",
            acceptance: ["AC-047-03"],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(fixture, "docs/specs/047-fixture.md"),
      "**Feature**: `F-047`\nAC-047-03\n",
    );
    const script = path.join(root, "scripts/harness/check-specs.mjs");
    const testFile = path.join(fixture, "tests/fixture.test.ts");
    fs.writeFileSync(testFile, "// AC-047-03 appears only in a comment\n");
    expect(
      run("node", [script, "--target", fixture, "--strict-ac", "F-047"]).status,
    ).not.toBe(0);
    fs.writeFileSync(
      testFile,
      'it("AC-047-03 TypeScript test name", () => {});\n',
    );
    expect(
      run("node", [script, "--target", fixture, "--strict-ac", "F-047"]).status,
    ).toBe(0);
    fs.rmSync(testFile);
    fs.mkdirSync(path.join(fixture, "crates/fixture/src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(fixture, "crates/fixture/src/lib.rs"),
      "#[cfg(test)]\nmod tests { #[test] fn ac_047_03_rust_test_name() {} }\n",
    );
    expect(
      run("node", [script, "--target", fixture, "--strict-ac", "F-047"]).status,
    ).toBe(0);
    fs.rmSync(fixture, { recursive: true, force: true });
  });

  it("AC-047-04 reports missing dist output and evidence paths without blocking by default", () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "lyo-dist-"));
    const size = spawnSync(
      "node",
      [path.join(root, "scripts/perf/dist-size.mjs")],
      {
        cwd: fixture,
        encoding: "utf8",
      },
    );
    expect(size.status).not.toBe(0);
    expect(`${size.stdout}${size.stderr}`).toContain("Build the app first");
    fs.rmSync(fixture, { recursive: true, force: true });
    const evidenceFixture = fs.mkdtempSync(
      path.join(os.tmpdir(), "lyo-evidence-"),
    );
    fs.mkdirSync(path.join(evidenceFixture, "docs/specs"), { recursive: true });
    fs.writeFileSync(
      path.join(evidenceFixture, "docs/specs/bad.md"),
      "Evidence fixture points at docs/specs/does-not-exist.md\n",
    );
    const report = output("node", [
      "scripts/harness/check-evidence-paths.mjs",
      "--target",
      evidenceFixture,
    ]);
    expect(report.status).toBe(0);
    expect(report.text).toContain("does-not-exist.md");
    const evidence = output("node", [
      "scripts/harness/check-evidence-paths.mjs",
      "--target",
      evidenceFixture,
      "--strict",
    ]);
    expect(evidence.status).not.toBe(0);
    expect(evidence.text).toContain("does-not-exist.md");
    fs.rmSync(evidenceFixture, { recursive: true, force: true });
  });
});
