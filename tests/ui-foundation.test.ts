import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "../apps/lyo-app/node_modules/react";
import { build } from "../apps/lyo-app/node_modules/vite";
import {
  darkTokens,
  tokens,
} from "../packages/design-tokens/src/generated/tokens";
import { iconMarkup, iconPaths } from "../packages/design-tokens/src/icons";
import { createLoroSession } from "../packages/editor/src";
import { InMemoryHostBridge } from "../packages/host-bridge/src";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (file: string) => readFileSync(join(root, file), "utf8");
const spec = read("docs/specs/016-ui-foundation-shell.md");
const uiSource = read("packages/ui/src/index.tsx");
const css = read("packages/ui/src/ui.css");
const editorCss = read("packages/editor/src/editor.css");
const iconsSource = read("packages/design-tokens/src/icons.ts");

const requiredIcons = [
  "sidebar-left",
  "sidebar-right",
  "search",
  "plus",
  "more",
  "grip",
  "chevron-right",
  "chevron-down",
  "chevron-left",
  "close",
  "check",
  "doc",
  "page-plus",
  "history",
  "transfer",
  "import",
  "export",
  "outline",
  "monitor",
  "sun",
  "moon",
  "width",
  "trash",
  "pin",
  "pin-off",
  "edit",
  "smile",
  "move",
  "sync",
  "server",
  "cloud",
  "shield",
  "camera",
  "laptop",
  "key",
  "clock",
  "check-circle",
  "alert",
  "info",
  "copy",
  "restore",
  "bold",
  "italic",
  "underline",
  "strike",
  "code",
  "link",
  "text-color",
  "highlight",
  "text",
  "heading-1",
  "heading-2",
  "heading-3",
  "list-bullet",
  "list-ordered",
  "task",
  "toggle",
  "quote",
  "callout",
  "code-block",
  "table",
  "diagram",
  "math",
  "divider",
  "image",
  "attachment",
  "row-above",
  "row-below",
  "col-left",
  "col-right",
  "row-delete",
  "col-delete",
  "merge",
  "split",
  "header-row",
  "header-col",
  "paint",
  "arrow-up",
  "arrow-down",
  "wrap",
] as const;

function runGeneratorWithUi(ui: unknown) {
  const temp = mkdtempSync(join(tmpdir(), "lyo-f016-"));
  try {
    const tokenDir = join(temp, "packages/design-tokens");
    mkdirSync(tokenDir, { recursive: true });
    const fixture = JSON.parse(
      read("packages/design-tokens/tokens.json"),
    ) as Record<string, unknown>;
    fixture.ui = ui;
    writeFileSync(join(tokenDir, "tokens.json"), JSON.stringify(fixture));
    try {
      execFileSync(
        process.execPath,
        [
          join(root, "packages/design-tokens/scripts/generate.mjs"),
          "--root",
          temp,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      return { ok: true, stderr: "" };
    } catch (error) {
      const result = error as { stderr?: Buffer | string };
      return { ok: false, stderr: String(result.stderr ?? "") };
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const workspaceEntry = (async () => {
  const appRequire = createRequire(
    new URL("../apps/lyo-app/package.json", import.meta.url),
  );
  const bundle = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      ssr: fileURLToPath(
        new URL("../packages/ui/src/index.tsx", import.meta.url),
      ),
      write: false,
      rollupOptions: { external: (id) => id.startsWith("@lyo/diagrams/") },
    },
    plugins: [
      {
        name: "app-react",
        enforce: "pre",
        resolveId(id: string) {
          if (id === "react" || id.startsWith("react/")) {
            return {
              id: pathToFileURL(appRequire.resolve(id)).href,
              external: true,
            };
          }
        },
      },
    ],
  });
  if (!("output" in bundle)) throw new Error("missing workspace bundle");
  const chunk = bundle.output.find(
    (file) => file.type === "chunk" && file.isEntry,
  );
  if (chunk?.type !== "chunk") throw new Error("missing workspace entry");
  return `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`;
})();

async function renderWorkspace() {
  const bridge = new InMemoryHostBridge(() => createLoroSession().doc);
  const page = await bridge.createPage(null, "测试页面");
  const child = await bridge.createPage(page, "子页面");
  const { window } = new JSDOM("<!doctype html><body></body>");
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal("window", window);
  for (const key of [
    "document",
    "Event",
    "KeyboardEvent",
    "MouseEvent",
    "Node",
    "HTMLElement",
    "HTMLInputElement",
  ] as const)
    vi.stubGlobal(key, window[key]);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("min-width"),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const { createRoot } = await import(
    "../apps/lyo-app/node_modules/react-dom/client"
  );
  const root = createRoot(host);
  const { LyoWorkspaceApp: Workspace } = (await import(
    /* @vite-ignore */ await workspaceEntry
  )) as typeof import("../packages/ui/src");
  await act(async () => {
    root.render(
      createElement(Workspace, {
        bridge,
        Editor: ({ docId }: { docId: string }) =>
          createElement("div", { "data-page": docId }),
      }),
    );
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  return { bridge, child, host, root, window };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("F-016 UI foundation", () => {
  it("AC-016-01 generates themed UI tokens and rejects reserved groups", () => {
    expect(tokens["size-titlebar"]).toBe("44px");
    expect(tokens["size-sidebar"]).toBe("256px");
    expect(tokens["size-rail"]).toBe("240px");
    expect(tokens["size-statusbar"]).toBe("28px");
    expect(tokens["surface-canvas"]).toBeDefined();
    expect(tokens["surface-canvas"]).not.toBeUndefined();
    expect(darkTokens["surface-canvas"]).toBeDefined();
    expect(tokens["surface-canvas"]).not.toBe(darkTokens["surface-canvas"]);
    expect(read("packages/design-tokens/src/generated/tokens.css")).toContain(
      "--lyo-surface-canvas: #FFFFFF;",
    );
    expect(read("packages/design-tokens/src/generated/tokens.css")).toContain(
      "--lyo-surface-canvas: #1B1C1F;",
    );
    execFileSync(
      process.execPath,
      ["packages/design-tokens/scripts/generate.mjs", "--check"],
      { cwd: root, encoding: "utf8" },
    );
    const result = runGeneratorWithUi({ shell: { value: "reserved" } });
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain('ui token group "shell" is reserved');
    expect(runGeneratorWithUi({ semantic: { "blue-text": "#000" } }).ok).toBe(
      false,
    );
    expect(runGeneratorWithUi({ invalid: { light: "#fff" } }).ok).toBe(false);
  });

  it("AC-016-02 exposes the complete offline SVG icon set without titles", () => {
    for (const name of requiredIcons) expect(iconPaths[name]).toBeDefined();
    expect(iconPaths.outline).toBe("M3 4h10 M6 8h7 M6 12h7 M3 8h.01 M3 12h.01");
    expect(iconMarkup("close")).toContain('stroke-width="1.5"');
    expect(iconMarkup("close")).toContain('aria-hidden="true"');
    expect(iconMarkup("close")).not.toContain("<title>");
    expect(iconsSource).not.toMatch(/xmlns=|https?:\/\//);
    expect(uiSource).not.toContain('className="lyo-icon"');
    expect(uiSource).toContain('<Icon name="close" />');
  });

  it("AC-016-02 renders icon-only controls without glyph text", async () => {
    const rendered = await renderWorkspace();
    try {
      for (const button of rendered.host.querySelectorAll("button")) {
        expect(button.textContent).not.toMatch(/[☰◫＋⋯▤×]/);
      }
      for (const icon of rendered.host.querySelectorAll("svg.lyo-icon")) {
        expect(icon.getAttribute("aria-hidden")).toBe("true");
        expect(icon.querySelector("title")).toBeNull();
      }
    } finally {
      await act(async () => rendered.root.unmount());
      rendered.window.close();
    }
  });

  it("AC-016-03 uses token-sized three-column shell and responsive drawers", () => {
    expect(css).toContain(
      'grid-template-areas: "left top top" "left doc right" "left status status"',
    );
    expect(css).toContain("var(--lyo-size-titlebar)");
    expect(css).toContain("var(--lyo-size-sidebar)");
    expect(css).toContain("var(--lyo-size-rail)");
    expect(css).toContain("@media (max-width: 1279px)");
    expect(css).toContain("@media (max-width: 899px)");
    expect(uiSource).toContain('data-left={left ? "open" : "closed"}');
    expect(uiSource).toContain('data-right={right ? "open" : "closed"}');
    expect(uiSource).toContain('aria-label="关闭侧栏"');
  });

  it("styles the page title as an unframed canvas heading", () => {
    const title = css.match(/^\.lyo-workspace \.lyo-title \{([^}]*)\}/m)?.[1];
    expect(title).toContain("background: transparent;");
    expect(title).toContain("border-color: transparent;");
    expect(title).toContain("var(--lyo-weight-bold) var(--lyo-type-28)");
  });

  it("renders the full device ID in its own truncatable element beside copy", async () => {
    const rendered = await renderWorkspace();
    try {
      const trigger =
        rendered.host.querySelector<HTMLButtonElement>(".lyo-sync-pill");
      await act(async () => trigger?.click());
      const value = rendered.host.querySelector<HTMLSpanElement>(
        '.lyo-kv-grid dd > span.lyo-mono-value:has(+ button[aria-label="复制设备 ID"])',
      );
      const { device_id } = await rendered.bridge.getVaultStatus();
      expect(value?.textContent).toBe(device_id);
      expect(value?.title).toBe(device_id);
      expect(css).toMatch(
        /\.lyo-kv-grid \.lyo-mono-value \{[^}]*text-overflow: ellipsis;/,
      );
    } finally {
      await act(async () => rendered.root.unmount());
      rendered.window.close();
    }
  });

  it("isolates task checkboxes from the shell input padding and resets UA margins", () => {
    expect(css).toContain(
      '.lyo-workspace input:where(:not([type="checkbox"]))',
    );
    const checkbox = editorCss.match(
      /li\[data-type="task-item"\] > input \{([^}]*)\}/,
    )?.[1];
    expect(checkbox).toContain("padding: 0;");
    expect(checkbox).toContain("margin: 0;");
    expect(checkbox).toContain("box-sizing: border-box;");
  });

  it("AC-016-04 keeps aligned tree rows and a non-flow page-actions popover", () => {
    expect(css).toContain("--lyo-shell-depth");
    expect(uiSource).toContain('style={{ "--lyo-shell-depth": depth }');
    expect(uiSource).toContain('className="lyo-layer"');
    expect(uiSource).toContain('className="lyo-popover lyo-page-actions"');
    expect(uiSource).toContain("aria-label={");
    expect(uiSource).toContain('"页面操作"');
    for (const label of [
      "新建子页面",
      "重命名",
      "置顶收藏",
      "更换图标…",
      "移动到…",
      "移入回收站",
    ])
      expect(uiSource).toContain(label);
    expect(css).toContain(
      ".lyo-tree-row:is(:hover, :focus-within) .lyo-tree-add",
    );
    expect(css).toContain('.lyo-tree-menu[aria-expanded="true"]');
  });

  it("AC-016-04 opens the tree popover in the layer and restores focus", async () => {
    const rendered = await renderWorkspace();
    try {
      const trigger = rendered.host.querySelector<HTMLButtonElement>(
        '[aria-label="测试页面 的页面操作"]',
      );
      expect(trigger).not.toBeNull();
      await act(async () => trigger?.click());
      const menu = rendered.host.querySelector('.lyo-popover[role="menu"]');
      expect(menu).not.toBeNull();
      expect(menu?.closest("ul.lyo-tree")).toBeNull();
      expect(menu?.querySelectorAll('[role="menuitem"]')).toHaveLength(6);
      expect(menu?.querySelector('[role="separator"]')).not.toBeNull();
      const first = menu?.querySelector<HTMLButtonElement>('[role="menuitem"]');
      first?.focus();
      await act(async () =>
        first?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
        ),
      );
      expect(rendered.window.document.activeElement).toBe(
        menu?.querySelectorAll("[role=menuitem]")[1],
      );
      await act(async () =>
        menu?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        ),
      );
      expect(
        rendered.host.querySelector('.lyo-popover[role="menu"]'),
      ).toBeNull();
      expect(rendered.window.document.activeElement).toBe(trigger);
    } finally {
      await act(async () => rendered.root.unmount());
      rendered.window.close();
    }
  });

  it("AC-016-05 provides a keyboard reachable three-state theme radiogroup", () => {
    expect(uiSource).toContain('role="radiogroup" aria-label="主题"');
    expect(uiSource).toContain('role="radio"');
    expect(uiSource).toContain('event.key === "ArrowRight"');
    expect(uiSource).toContain('event.key === "ArrowLeft"');
    expect(uiSource).toContain('event.key === "Home"');
    expect(uiSource).toContain('event.key === "End"');
    expect(uiSource).toContain("data-theme=");
    expect(uiSource).not.toMatch(/<select[^>]*aria-label="主题"/);
  });

  it("AC-016-05 updates the theme through radio clicks and keyboard movement", async () => {
    const rendered = await renderWorkspace();
    try {
      const dark = rendered.host.querySelector<HTMLButtonElement>(
        'button[role="radio"][aria-label="深色"]',
      );
      expect(dark).not.toBeNull();
      await act(async () => dark?.click());
      expect(
        rendered.host
          .querySelector("main.lyo-workspace")
          ?.getAttribute("data-theme"),
      ).toBe("dark");
      const system = rendered.host.querySelector<HTMLButtonElement>(
        'button[role="radio"][aria-label="跟随系统"]',
      );
      system?.focus();
      await act(async () =>
        system?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
        ),
      );
      expect(
        rendered.host
          .querySelector<HTMLButtonElement>(
            'button[role="radio"][aria-label="浅色"]',
          )
          ?.getAttribute("aria-checked"),
      ).toBe("true");
      await act(async () =>
        rendered.window.document.activeElement?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "End", bubbles: true }),
        ),
      );
      expect(
        rendered.host
          .querySelector("main.lyo-workspace")
          ?.getAttribute("data-theme"),
      ).toBe("dark");
    } finally {
      await act(async () => rendered.root.unmount());
      rendered.window.close();
    }
  });

  it("AC-016-06 renders sync states, health indicators, and timestamp labels", () => {
    expect(uiSource).toContain('? "error"');
    expect(uiSource).toContain('? "pending"');
    expect(uiSource).toContain('? "synced"');
    expect(uiSource).toContain('className="lyo-sync-pill"');
    expect(uiSource).toContain(
      'data-healthy={status?.vps_healthy ? "true" : "false"}',
    );
    expect(uiSource).toContain(
      'data-healthy={status?.koofr_healthy ? "true" : "false"}',
    );
    expect(uiSource).toContain("同步 {clock(status?.last_sync_at)}");
    expect(uiSource).toContain("快照 {clock(status?.last_snapshot_at)}");
    expect(uiSource).toContain("备份 {clock(status?.last_backup_at)}");
  });

  it("AC-016-06 renders sync, health, and backup status content", async () => {
    const rendered = await renderWorkspace();
    try {
      expect(rendered.host.querySelector(".lyo-sync-pill")).not.toBeNull();
      expect(rendered.host.querySelector(".lyo-health")?.textContent).toContain(
        "VPS",
      );
      expect(rendered.host.querySelector(".lyo-health")?.textContent).toContain(
        "Koofr",
      );
      expect(rendered.host.textContent).toContain("同步");
      expect(rendered.host.textContent).toContain("快照");
      expect(rendered.host.textContent).toContain("备份");
    } finally {
      await act(async () => rendered.root.unmount());
      rendered.window.close();
    }
  });

  it("AC-016-07 applies fine scrolling and reduced-motion fallbacks", () => {
    expect(css).toContain(".lyo-scroll");
    expect(css).toContain("scrollbar-width: thin");
    expect(css).toContain("::-webkit-scrollbar");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("animation-duration: 0ms !important");
    expect(css).toContain("transition-duration: 0ms !important");
    expect(css).toContain("lyo-pending-pulse");
  });

  it("AC-016-08 keeps icon button migration, Vite prebuild exclusions, and spec coverage", () => {
    const vite = read("apps/lyo-app/vite.config.ts");
    expect(vite).toContain('exclude: ["loro-crdt"]');
    expect(vite).toContain('target: "esnext"');
    expect(uiSource).not.toContain('className="lyo-icon lyo-');
    expect(css).toContain(".lyo-icon-btn");
    for (const id of [
      "AC-016-01",
      "AC-016-02",
      "AC-016-03",
      "AC-016-04",
      "AC-016-05",
      "AC-016-06",
      "AC-016-07",
      "AC-016-08",
    ])
      expect(spec).toContain(id);
  });
});
