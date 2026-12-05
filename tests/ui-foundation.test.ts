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
const homeSource = read("packages/ui/src/HomeView.tsx");
const editorCss = read("packages/editor/src/editor.css");
const iconsSource = read("packages/design-tokens/src/icons.ts");

describe("F-035 visual polish", () => {
  it("AC-035-01 renders four distinct table insertion icons with the shared stroke style", () => {
    const directions = [
      "row-above",
      "row-below",
      "col-left",
      "col-right",
    ] as const;
    expect(new Set(directions.map((name) => iconPaths[name])).size).toBe(4);
    for (const name of directions) {
      const svg = iconMarkup(name);
      expect(svg).toContain('viewBox="0 0 16 16"');
      expect(svg).toContain('stroke-width="1.5"');
      expect(svg).toContain('stroke-linecap="round"');
      expect(svg).toContain('stroke-linejoin="round"');
    }
  });

  it("AC-035-02 transitions only the active color and shadow properties with fast motion tokens", () => {
    const rules = new Map(
      [...css.matchAll(/^([^\s\n][^\n]*?) \{([^{}]+)\}/gm)].map(
        ([, selector, block]) => [selector, block],
      ),
    );
    const motion = "var(--lyo-duration-fast) var(--lyo-ease-standard)";
    for (const [selector, properties] of [
      [".lyo-tree-row", ["background-color"]],
      [".lyo-icon-btn", ["color", "background-color"]],
      [".lyo-menu-item", ["background-color"]],
      [".lyo-crumb", ["background-color", "color"]],
      [".lyo-home-row td", ["background-color"]],
      ['.lyo-workspace .lyo-tabs [role="tab"]', ["color", "box-shadow"]],
    ] as const) {
      const transition = rules
        .get(selector)
        ?.match(/transition:\s*([^;]+);/)?.[1];
      expect(transition?.split(",").map((value) => value.trim())).toEqual(
        properties.map((property) => `${property} ${motion}`),
      );
    }
    expect(css).not.toMatch(/transition:\s*all\b/);
  });

  it("AC-035-03 animates the desktop grid tracks and keeps closed floating panels out of layout", () => {
    expect(css).toMatch(
      /grid-template-columns: var\(--lyo-shell-left\) minmax\(0, 1fr\) var\(\s*--lyo-shell-right\s*\);/,
    );
    expect(css).toMatch(
      /transition: grid-template-columns var\(--lyo-duration-base\)\s+var\(--lyo-ease-standard\);/,
    );
    for (const panel of ["left", "right"]) {
      expect(css).toContain(`--lyo-shell-${panel}: 0px;`);
      expect(css).toContain(`.lyo-${panel}[hidden] {`);
      expect(css).toContain(
        `.lyo-workspace[data-${panel}="closed"] .lyo-${panel} {\n    display: none;`,
      );
    }
    expect(css).toMatch(/\.lyo-left \{[^}]*overflow: hidden;/);
    expect(css).toMatch(/\.lyo-right\[hidden\] \{[^}]*overflow: hidden;/);
  });

  it("AC-035-04 reserves the full block handle offset at narrow widths", () => {
    expect(css.match(/\.lyo-document-body\s*\{[^}]*\}/g)).toEqual([
      expect.stringContaining("var(--lyo-size-doc-pad-inline)"),
    ]);
    expect(Number.parseFloat(tokens["size-doc-pad-inline"])).toBe(
      Number.parseFloat(tokens["size-gutter"]) +
        Number.parseFloat(tokens["space-2"]),
    );
  });

  it("AC-035-05 shares highlight and callout styling and tokenizes decoration dimensions", () => {
    expect(editorCss.match(/box-decoration-break: clone;/g)).toHaveLength(1);
    expect(editorCss).toContain("border-radius: var(--lyo-radius-2);");
    expect(editorCss).toContain("padding-block: var(--lyo-space-px);");
    expect(editorCss.match(/--lyo-callout-ring:/g)).toHaveLength(1);
    expect(editorCss.match(/--lyo-callout-bg:/g)).toHaveLength(7);
    expect(editorCss).toMatch(
      /--lyo-callout-ring: color-mix\(\s*in srgb,\s*var\(--lyo-callout-ink\) 16%,\s*transparent\s*\);/,
    );
    expect(editorCss).not.toMatch(
      /(?:radius|padding[\w-]*|margin[\w-]*|gap):[^;{}]*\dpx/,
    );
    expect(editorCss).toContain("column-gap: var(--lyo-space-task-gap);");
    expect(editorCss).toContain("inline-size: var(--lyo-size-task-checkbox);");
    expect(editorCss).toContain("block-size: var(--lyo-size-task-checkbox);");
    expect(editorCss).toContain(
      "inline-size: var(--lyo-size-task-check-width);",
    );
    expect(editorCss).toContain(
      "block-size: var(--lyo-size-task-check-height);",
    );
  });

  it("AC-035-06 gives top-level paragraphs 10px spacing and uses the macOS code font fallbacks", () => {
    expect(tokens["paragraph-gap"]).toBe("10px");
    expect(tokens["space-paragraph-nested"]).toBe("6px");
    expect(editorCss).toMatch(
      /\.lyo-editor \.ProseMirror p \{[^}]*margin: 0 0 var\(--lyo-space-paragraph-nested\);/,
    );
    expect(editorCss).toMatch(
      /\.lyo-editor \.ProseMirror > p \{[^}]*margin-block-end: var\(--lyo-paragraph-gap\);/,
    );
    expect(tokens["font-code"]).toBe(
      "JetBrains Mono, SFMono-Regular, Menlo, Consolas, monospace",
    );
  });

  it("AC-035-07 applies the global reduced motion override to the workspace and its controls", () => {
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\*,\s*\*::before,\s*\*::after\s*\{[^}]*transition-duration: 0ms !important;/,
    );
  });
});

describe("F-025 editor visuals", () => {
  it("AC-025-02 overrides the workspace input selector and draws a filled toggle disclosure", () => {
    const summaryRule = editorCss.match(
      /\.lyo-editor \.lyo-toggle__summary\s*\{[^}]+\}/,
    )?.[0];
    const keyboardRule = editorCss.match(
      /\[data-focus-modality="keyboard"\]\s+\.lyo-editor\s+\.lyo-toggle__summary:focus-visible\s*\{[^}]+\}/,
    )?.[0];
    const formRule = css.match(
      /\.lyo-workspace input:where\([^\n]+\n\.lyo-workspace select \{[^}]+\}/,
    )?.[0];
    expect(formRule).toBeDefined(); // (0,1,1), since :where contributes zero specificity
    expect(summaryRule).toBeDefined(); // (0,2,0)
    expect(keyboardRule).toContain("outline: none;");
    expect(summaryRule).toContain("appearance: none;");
    expect(summaryRule).toContain("font: inherit;");
    expect(summaryRule).toContain("color: inherit;");
    const { window } = new JSDOM(`
      <style>${formRule}\n${summaryRule}</style>
      <div class="lyo-workspace"><div class="lyo-editor">
        <input class="lyo-toggle__summary">
      </div></div>
    `);
    try {
      const summary = window.document.querySelector(".lyo-toggle__summary");
      if (!summary) throw new Error("Toggle title input missing");
      const style = window.getComputedStyle(summary);
      expect(style.border).toBe("0px");
      expect(style.backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(style.boxShadow).toBe("none");
      expect(style.outline).toBe("none");
    } finally {
      window.close();
    }
    expect(editorCss).toContain("color: var(--lyo-fg-disabled);");
    expect(editorCss).toContain(
      '.lyo-toggle__chevron[aria-expanded="true"] svg',
    );
    expect(read("packages/editor/src/toggleView.ts")).toContain(
      'createIconElement("triangle-right")',
    );
    expect(iconMarkup("triangle-right")).toContain(
      'fill="currentColor" stroke="none"',
    );
  });

  it("AC-025-07 renders distinct H1, H2 and H3 numerals at 16 pixels", async () => {
    const { Resvg } = await import("@resvg/resvg-js");
    const names = ["heading-1", "heading-2", "heading-3"] as const;
    const letter = "M2 3v10 M2 8h5 M7 3v10";
    const digits = names.map((name) => {
      expect(iconPaths[name]).toMatch(/^M2 3v10 M2 8h5 M7 3v10 M1[01]/);
      return iconPaths[name].slice(letter.length).trim();
    });
    expect(digits[0]).toMatch(/l2-1\.5V13$/); // Diagonal cap and upright of 1
    expect(digits[1]).toMatch(/H14$/); // Foot of 2
    expect(digits[2]).toMatch(/h3\.5l-2 2\.5c/); // Top and open lower curve of 3
    expect(new Set(digits).size).toBe(3);
    const images = names.map((name) =>
      new Resvg(
        iconMarkup(name).replace(
          "<svg ",
          '<svg xmlns="http:' + '//www.w3.org/2000/svg" ',
        ),
      ).render(),
    );
    for (const image of images) {
      expect(image.width).toBe(16);
      expect(image.height).toBe(16);
    }
    for (const [index, image] of images.entries()) {
      for (const other of images.slice(index + 1)) {
        const pixels = image.pixels;
        const comparison = other.pixels;
        let different = 0;
        for (let y = 0; y < 16; y++)
          for (let x = 9; x < 16; x++) {
            const alpha = (y * 16 + x) * 4 + 3;
            if (Math.abs(pixels[alpha] - comparison[alpha]) > 64) different++;
          }
        expect(different).toBeGreaterThanOrEqual(5);
      }
    }
  });
});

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

async function renderWorkspace(
  seed?: (bridge: InMemoryHostBridge) => Promise<void>,
  platform = "MacIntel",
) {
  const bridge = new InMemoryHostBridge(() => createLoroSession().doc);
  const page = await bridge.createPage(null, "测试页面");
  const child = await bridge.createPage(page, "子页面");
  await seed?.(bridge);
  const { window } = new JSDOM("<!doctype html><body></body>");
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal("window", window);
  vi.stubGlobal("navigator", { platform, userAgent: "" });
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
  const select = <T extends HTMLElement = HTMLElement>(selector: string) => {
    const found = host.querySelector<T>(selector);
    if (!found) throw new Error(`Missing ${selector}`);
    return found;
  };
  const click = (element: HTMLElement) => act(async () => element.click());
  const key = (
    element: EventTarget,
    key: string,
    options?: KeyboardEventInit,
  ) =>
    act(async () => {
      element.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          ...options,
          key,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  return { bridge, page, child, host, root, window, select, click, key };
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
    expect(title).toContain("var(--lyo-weight-bold) var(--lyo-type-32)");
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
    expect(css).toMatch(/\.lyo-popover \{[^}]*position: fixed;/);
    expect(css).toContain("var(--lyo-size-menu)");
    expect(css).toContain('.lyo-tree-row:is(:hover, [data-menu-open="true"])');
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

  it("AC-016-05 updates all three appearance settings with mouse and keyboard", async () => {
    const ui = await renderWorkspace();
    try {
      const trigger = ui.select('button[aria-label="更多操作"]');
      const workspace = ui.select("main.lyo-workspace");
      await ui.click(trigger);
      const appearance = ui.select('[role="menuitem"][aria-haspopup="menu"]');
      await ui.key(appearance, "ArrowRight");
      const choices = [
        ...ui.host.querySelectorAll<HTMLButtonElement>(
          '[role="menu"][aria-label="外观"] [role="menuitemradio"]',
        ),
      ];
      expect(choices.map((item) => item.textContent?.trim())).toEqual([
        "跟随系统",
        "浅色",
        "深色",
      ]);
      expect(choices.map((item) => item.getAttribute("aria-checked"))).toEqual([
        "true",
        "false",
        "false",
      ]);
      expect(document.activeElement).toBe(choices[0]);
      await ui.key(ui.select('[role="menuitemradio"]'), "ArrowLeft");
      expect(document.activeElement).toBe(appearance);
      expect(appearance.getAttribute("aria-expanded")).toBe("false");
      await ui.key(appearance, "ArrowRight");
      await ui.key(ui.select('[role="menuitemradio"]'), "End");
      expect(document.activeElement?.textContent).toBe("深色");
      await ui.click(ui.select('[role="menuitemradio"]:last-child'));
      expect(workspace.dataset.theme).toBe("dark");
      expect(document.activeElement).toBe(trigger);
      await ui.click(trigger);
      await ui.click(ui.select('[role="menuitem"][aria-haspopup="menu"]'));
      const dark = ui.select('[role="menuitemradio"][aria-checked="true"]');
      expect(dark.textContent).toBe("深色");
      await ui.key(dark, "ArrowUp");
      expect(document.activeElement).toBe(
        ui.host.querySelectorAll('[role="menuitemradio"]')[1],
      );
      await ui.click(ui.select('[role="menuitemradio"]:nth-child(2)'));
      expect(workspace.dataset.theme).toBe("light");
      await ui.click(trigger);
      await ui.click(ui.select('[role="menuitem"][aria-haspopup="menu"]'));
      await ui.click(ui.select('[role="menuitemradio"]'));
      expect(workspace.dataset.theme).toBe("light");
    } finally {
      await act(async () => ui.root.unmount());
      ui.window.close();
    }
  });

  it("AC-014-02 renders Windows shortcut labels and removes titlebar inset", async () => {
    const ui = await renderWorkspace(undefined, "Win32");
    try {
      expect(ui.select(".lyo-search-trigger kbd").textContent).toBe("Ctrl K");
      expect(ui.select(".lyo-home-card kbd").textContent).toBe("Ctrl N");
      expect(ui.window.document.documentElement.dataset.platform).toBe(
        "windows",
      );
      expect(css).toContain(':root[data-platform="windows"]');
      expect(css).toContain("--lyo-size-titlebar-inset: 0px;");
      expect(css).toContain("--lyo-size-traffic-light-center: 0px;");
    } finally {
      await act(async () => ui.root.unmount());
      ui.window.close();
    }
    const mac = await renderWorkspace(undefined, "MacIntel");
    try {
      expect(mac.select(".lyo-search-trigger kbd").textContent).toBe("⌘ K");
      expect(mac.select(".lyo-home-card kbd").textContent).toBe("⌘N");
      expect(mac.window.document.documentElement.dataset.platform).toBe(
        "macos",
      );
    } finally {
      await act(async () => mac.root.unmount());
      mac.window.close();
    }
  });

  it("AC-016-06 shows current sync and the latest backup event and opens details", async () => {
    const ui = await renderWorkspace(async (bridge) => {
      await bridge.pairVps("https://sync.lyo.local", "code", "Mac");
      await bridge.createLocalSnapshot();
      await bridge.uploadSnapshotToKoofr({
        username: "user",
        password: "pass",
      });
    });
    try {
      const pill = ui.select(".lyo-sync-pill");
      expect(pill.dataset.state).toBe("pending");
      expect(pill.textContent).toMatch(/\d+ 项待同步/);
      expect(ui.select(".lyo-status__times").textContent).toMatch(
        /^已备份 · 今天 /,
      );
      await ui.click(pill);
      const details = ui.select("dialog[open] .lyo-status-details");
      for (const label of ["最后同步", "本地快照", "Koofr 备份", "VPS"]) {
        expect(details.textContent).toContain(label);
      }
    } finally {
      await act(async () => ui.root.unmount());
      ui.window.close();
    }
  });

  it("AC-016-07 applies fine scrolling and reduced-motion fallbacks", () => {
    expect(css).toContain(".lyo-scroll");
    expect(css).toContain("background-clip: content-box");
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

describe("F-019 native shell", () => {
  it("AC-019-01 renders the offline brand and generates non-solid PNGs at all three sizes", async () => {
    const { Resvg } = await import("@resvg/resvg-js");
    const base = "apps/lyo-app/src-tauri/icons";
    const svg = read(`${base}/source/lyo-icon.svg`);
    expect(tokens["brand-from"]).toBe("#6A85FF");
    expect(tokens["brand-to"]).toBe("#3A4FE0");
    expect(tokens["size-menu"]).toBe("220px");
    expect(tokens["size-menu-wide"]).toBe("248px");
    expect(tokens["size-menu-max-h"]).toBe("360px");
    expect(tokens["size-doc-tail"]).toBe("240px");
    expect(tokens["size-titlebar-inset"]).toBe("80px");
    for (const name of [
      "home",
      "clock",
      "star",
      "convert",
      "palette",
      "link",
      "duplicate",
      "arrow-up",
      "arrow-down",
      "wrap",
      "paperclip",
      "open-external",
      "download",
      "replace",
      "eye",
      "columns",
      "code",
      "finder",
    ] as const)
      expect(iconMarkup(name)).toContain('stroke-width="1.5"');
    for (const [file, size] of [
      ["icon.png", 1024],
      ["128x128.png", 128],
      ["32x32.png", 32],
    ] as const) {
      const rendered = new Resvg(svg, {
        fitTo: { mode: "width", value: size },
      }).render();
      const png = readFileSync(join(root, base, file));
      expect(png.readUInt32BE(16)).toBe(size);
      expect(png.readUInt32BE(20)).toBe(size);
      const pixels = rendered.pixels;
      const sample = (x: number, y: number) => {
        const offset = (y * size + x) * 4;
        return pixels.subarray(offset, offset + 4).toString("hex");
      };
      expect(
        new Set([
          sample(0, 0),
          sample(size / 4, size / 2),
          sample(Math.floor(size * 0.41), size / 2),
        ]).size,
      ).toBe(3);
      expect(png.equals(rendered.asPng())).toBe(true);
    }
    const ui = await renderWorkspace();
    try {
      const brand = ui.select(".lyo-left__head");
      expect(brand.textContent).toBe("Lyo");
      expect(brand.querySelector("svg")?.getAttribute("viewBox")).toBe(
        "0 0 20 20",
      );
      expect(
        brand.querySelectorAll("stop")[0]?.getAttribute("style"),
      ).toContain("var(--lyo-brand-from)");
      expect(
        brand.querySelectorAll("stop")[1]?.getAttribute("style"),
      ).toContain("var(--lyo-brand-to)");
    } finally {
      await act(async () => ui.root.unmount());
      ui.window.close();
    }
  });

  it("AC-019-02 keeps pointer focus quiet and changes modality on unmodified navigation keys", async () => {
    const ui = await renderWorkspace();
    try {
      const { document } = ui.window;
      const mode = () => document.documentElement.dataset.focusModality;
      expect(mode()).toBe("pointer");
      await ui.click(ui.select(".lyo-nav-label"));
      expect(document.activeElement).not.toBe(ui.select("#lyo-title"));
      await ui.key(ui.select("#lyo-title"), "End", { metaKey: true });
      await ui.key(ui.select("#lyo-title"), "ArrowLeft", { ctrlKey: true });
      expect(mode()).toBe("pointer");
      await ui.click(ui.select(".lyo-sync-pill"));
      const tab = ui.select('dialog[open] [role="tab"]');
      expect(document.activeElement).toBe(tab);
      expect(mode()).toBe("pointer");
      await ui.key(tab, "ArrowLeft");
      expect(document.activeElement?.textContent).toBe("Koofr 容灾备份");
      expect(mode()).toBe("keyboard");
      await act(async () =>
        tab.dispatchEvent(
          new ui.window.MouseEvent("pointerdown", { bubbles: true }),
        ),
      );
      expect(mode()).toBe("pointer");
      await ui.key(tab, "Tab");
      expect(mode()).toBe("keyboard");
      expect(css).toMatch(
        /\[data-focus-modality="keyboard"\] \.lyo-workspace :focus-visible\s*\{[^}]*outline: 2px solid var\(--lyo-accent-ring\)/,
      );
      expect(css).toMatch(
        /\.lyo-title,[\s\S]*?\[role="tabpanel"\][\s\S]*?\):focus-visible\s*\{\s*outline: none/,
      );
      expect(css).toContain("box-shadow: inset 0 -2px 0 var(--lyo-accent)");
    } finally {
      await act(async () => ui.root.unmount());
      await ui.key(ui.window.document, "Tab");
      expect(
        ui.window.document.documentElement.dataset.focusModality,
      ).toBeUndefined();
      ui.window.close();
    }
  });

  it("AC-019-03 aligns leaf markers and keeps the reduced tree menu actionable", async () => {
    const ui = await renderWorkspace(async (bridge) => {
      const child = (await bridge.listPages()).find((page) => page.parent_id);
      if (!child) throw new Error("Missing child page");
      await bridge.setPageIcon(child.doc_id, "◆");
      await bridge.renamePage(child.doc_id, "");
    });
    try {
      const leaf = ui.select(".lyo-tree-row:has([data-leaf])");
      expect(
        leaf.querySelector("[data-leaf] + .lyo-nav-label [data-untitled]")
          ?.textContent,
      ).toBe("未命名页面");
      expect(leaf.querySelector(".lyo-page-icon")?.textContent).toBe("◆");
      expect(css).toMatch(
        /\.lyo-disclosure-spacer\[data-leaf\]::before\s*\{[^}]*var\(--lyo-fg-disabled\)/,
      );
      expect(css).toMatch(
        /\.lyo-tree-row\s+:is\(\.lyo-nav-label, \.lyo-tree-disclosure\):enabled:hover\s*\{\s*background: transparent/,
      );
      expect(css).not.toContain(".lyo-tree-row:focus-within");
      const trigger = ui.select<HTMLButtonElement>(
        ".lyo-tree-row:has([data-leaf]) .lyo-tree-menu",
      );
      await ui.click(trigger);
      const commands = [
        ...ui.select('[role="menu"]').querySelectorAll("button"),
      ];
      expect(commands.map((item) => item.textContent?.trim())).toEqual([
        "新建子页面",
        "置顶收藏",
        "重命名",
        "移动到…",
        "复制链接",
        "移入回收站",
      ]);
      expect(commands[5]?.dataset.tone).toBe("danger");
      await ui.click(ui.select('[role="menu"] button:nth-of-type(4)'));
      expect(ui.select('select[aria-label="移动到"] option').textContent).toBe(
        "顶层（我的页面）",
      );
      await ui.key(ui.select(".lyo-page-actions"), "Escape");
      expect(document.activeElement).toBe(trigger);
    } finally {
      await act(async () => ui.root.unmount());
      ui.window.close();
    }
  });

  it("AC-019-04 restores the last page, folds a deep path, and opens a hidden ancestor", async () => {
    const ui = await renderWorkspace(async (bridge) => {
      let parent: string | null = null;
      for (const title of ["项目", "规划", "年度", "季度", "本周"]) {
        parent = await bridge.createPage(parent, title);
      }
      if (parent) await bridge.recordPageOpened(parent);
      const [other] = await bridge.listPages();
      if (other)
        await bridge.saveFirstPaintCache({
          doc_id: other.doc_id,
          html: "<p>旧的缓存</p>",
        });
    });
    try {
      const crumb = ui.select(".lyo-breadcrumbs");
      expect(crumb.textContent).toBe("项目…季度本周");
      expect(crumb.querySelector('[aria-current="page"]')?.tagName).toBe(
        "SPAN",
      );
      await ui.click(ui.select('button[aria-label="显示隐藏的祖先页面"]'));
      const hidden = ui.select('[role="menu"][aria-label="祖先页面"]');
      expect(hidden.textContent).toBe("规划年度");
      await ui.key(hidden, "End");
      expect(document.activeElement?.textContent).toBe("年度");
      await ui.click(ui.select('[aria-label="祖先页面"] button:last-child'));
      expect(crumb.textContent).toBe("项目规划年度");
      await ui.click(ui.select(".lyo-home-entry"));
      expect(crumb.textContent).toBe("主页");
      await ui.click(ui.select(".lyo-trash-button"));
      expect(crumb.textContent).toBe("回收站");
      expect(uiSource).not.toContain("知识库");
      expect(homeSource).not.toContain("知识库");
    } finally {
      await act(async () => ui.root.unmount());
      ui.window.close();
    }
  });

  it("AC-019-05 starts at Home without a prior page and supports shortcuts, tabs, and row actions", async () => {
    const ui = await renderWorkspace();
    try {
      const sidebar = ui.select(".lyo-left");
      expect(sidebar.textContent).not.toContain("最近访问");
      expect(
        [...sidebar.querySelectorAll("h2")].map(
          (heading) => heading.textContent,
        ),
      ).toEqual(["我的页面"]);
      expect(ui.select(".lyo-home-entry").getAttribute("aria-current")).toBe(
        "page",
      );
      expect(ui.select(".lyo-home h1").textContent).toBe("主页");
      expect(ui.select(".lyo-home .lyo-overlay-empty").textContent).toContain(
        "暂无最近访问",
      );
      expect(ui.select(".lyo-home-card kbd").textContent).toBe("⌘N");
      await ui.click(ui.select(".lyo-home-card:last-child"));
      expect(ui.select("dialog[open] h2").textContent).toBe("导入与导出");
      await ui.key(ui.select("dialog[open]"), "Escape");
      await ui.key(ui.window.document, "n", { metaKey: true });
      const created = ui.select("[data-page]").dataset.page;
      expect(document.activeElement).toBe(ui.select("#lyo-title"));
      expect(await ui.bridge.getDocumentMeta(created ?? "")).toMatchObject({
        title: "",
      });
      await ui.click(ui.select(".lyo-home-entry"));
      expect(ui.select(".lyo-home-row").textContent).toContain("刚刚");
      await ui.click(ui.select(".lyo-home-menu"));
      const menu = ui.select('[role="menu"]');
      expect(
        [...menu.querySelectorAll("button")].map((item) =>
          item.textContent?.trim(),
        ),
      ).toEqual(["打开", "置顶收藏", "移入回收站"]);
      await ui.click(ui.select('[role="menu"] button:nth-of-type(2)'));
      expect(
        [...sidebar.querySelectorAll("h2")].map(
          (heading) => heading.textContent,
        ),
      ).toEqual(["置顶", "我的页面"]);
      await ui.key(ui.select('.lyo-home [role="tab"]'), "ArrowRight");
      expect(
        ui.select('.lyo-home [role="tab"][aria-selected="true"]').textContent,
      ).toBe("置顶");
      expect(ui.select(".lyo-home-row").textContent).toContain("未命名页面");
      await ui.click(ui.select(".lyo-home-menu"));
      await ui.click(ui.select('[role="menu"] button:first-child'));
      expect(ui.select("[data-page]").dataset.page).toBe(created);
      expect(css).toMatch(
        /@container \(width < 720px\)[\s\S]*?\.lyo-home-location\s*\{\s*display: none/,
      );
    } finally {
      await act(async () => ui.root.unmount());
      ui.window.close();
    }
  });

  it("AC-019-06 shows a sync failure after using the configured connection", async () => {
    const ui = await renderWorkspace(async (bridge) => {
      await bridge.saveKoofrSyncConfig("user", "pass", "space");
      const status = await bridge.getVaultStatus();
      vi.spyOn(bridge, "getVaultStatus").mockResolvedValue({
        ...status,
        sync_state: "synced",
        pending_outbox: 0,
      });
    });
    try {
      const pill = ui.select(".lyo-sync-pill");
      // F-041 pulls once on startup because a backup target is configured, so
      // that automatic run has to settle before the manual failure is armed.
      expect(pill.textContent).toBe("已同步");
      vi.spyOn(ui.bridge, "triggerSync").mockRejectedValueOnce(
        new Error("同步连接不可用"),
      );
      await ui.click(pill);
      await ui.click(ui.select(".lyo-sync-hero button"));
      expect(pill.textContent).toBe("同步失败");
      expect(pill.dataset.state).toBe("error");
      await ui.click(ui.select(".lyo-sync-hero button"));
      expect(pill.textContent).toBe("已同步");
    } finally {
      await act(async () => ui.root.unmount());
      ui.window.close();
    }
  });

  it("AC-019-06 applies the Overlay window setup and keeps only the native toolbar controls and sync capsule", async () => {
    const config = JSON.parse(read("apps/lyo-app/src-tauri/tauri.conf.json"));
    const capability = JSON.parse(
      read("apps/lyo-app/src-tauri/capabilities/main.json"),
    );
    expect(config.app.windows[0]).toMatchObject({
      titleBarStyle: "Overlay",
      hiddenTitle: true,
      trafficLightPosition: { x: 16, y: 20 },
    });
    expect(capability.permissions).toContain(
      "core:window:allow-start-dragging",
    );
    const ui = await renderWorkspace(async (bridge) => {
      const [page] = await bridge.listPages();
      if (page) await bridge.recordPageOpened(page.doc_id);
    });
    try {
      expect(
        ui.select(".lyo-left__head").hasAttribute("data-tauri-drag-region"),
      ).toBe(true);
      expect(
        ui.select(".lyo-top__drag").hasAttribute("data-tauri-drag-region"),
      ).toBe(true);
      expect(
        [...ui.select(".lyo-tools").querySelectorAll("button")].map((button) =>
          button.getAttribute("aria-label"),
        ),
      ).toEqual(["历史版本", "切换大纲与反链", "更多操作"]);
      expect(ui.select(".lyo-status").textContent).toBe("仅本地保存");
      expect(ui.select(".lyo-sync-pill").dataset.state).toBe("offline");
      await ui.click(ui.select('button[aria-label="切换大纲与反链"]'));
      expect(ui.select(".lyo-right").hidden).toBe(true);
      await ui.click(ui.select('button[aria-label="更多操作"]'));
      expect(ui.select('[role="menu"]').textContent).toBe(
        "外观全宽页面导入与导出…",
      );
      await ui.click(
        ui.select('[role="menuitemcheckbox"][aria-checked="false"]'),
      );
      expect(ui.select(".lyo-document-body").dataset.width).toBe("wide");
      await ui.click(ui.select('button[aria-label="更多操作"]'));
      expect(
        ui.select('[role="menuitemcheckbox"]').getAttribute("aria-checked"),
      ).toBe("true");
      await ui.click(ui.select('[role="menu"] button:last-child'));
      expect(ui.select("dialog[open] h2").textContent).toBe("导入与导出");
    } finally {
      await act(async () => ui.root.unmount());
      ui.window.close();
    }
  });
});

describe("F-022 native chrome", () => {
  it("AC-022-01 aligns the token-backed brand center with the AppKit traffic light and uses one L", async () => {
    const config = JSON.parse(read("apps/lyo-app/src-tauri/tauri.conf.json"));
    const center = Number.parseFloat(tokens["size-traffic-light-center"]);
    // Wry places the 14pt close button in a container resized to y + 14pt.
    // The button's 9pt bottom inset puts its center 2pt above that configured y.
    expect(center).toBe(config.app.windows[0].trafficLightPosition.y - 2);
    expect(css).toMatch(
      /\.lyo-left__head\s*\{[^}]*align-items: center;[^}]*block-size: calc\(var\(--lyo-size-traffic-light-center\) \* 2\);/,
    );
    const ui = await renderWorkspace();
    try {
      const mark = ui.select(".lyo-brand-mark");
      expect(mark.getAttribute("viewBox")).toBe("0 0 20 20");
      const [glyph] = mark.querySelectorAll("path");
      expect(mark.querySelectorAll("path")).toHaveLength(1);
      expect(glyph.getAttribute("fill")).toBe("var(--lyo-fg-on-accent)");
      expect(glyph.getAttribute("d")).toMatch(/V12h3/);
    } finally {
      await act(async () => ui.root.unmount());
      ui.window.close();
    }
  });

  it("AC-022-02 renders the matching single white L onto all three PNG sizes", () => {
    const iconRoot = join(root, "apps/lyo-app/src-tauri/icons");
    const svg = readFileSync(join(iconRoot, "source/lyo-icon.svg"), "utf8");
    const { window } = new JSDOM(svg, { contentType: "image/svg+xml" });
    try {
      const document = window.document;
      expect(document.querySelectorAll("linearGradient")).toHaveLength(1);
      expect(document.querySelector("rect")?.getAttribute("fill")).toBe(
        "url(#bg)",
      );
      const paths = document.querySelectorAll("path");
      expect(paths).toHaveLength(1);
      expect(paths[0].getAttribute("fill")).toBe("#FFFFFF");

      const resvg = new (createRequire(import.meta.url)(
        "@resvg/resvg-js",
      ).Resvg)(svg, {
        fitTo: { mode: "width", value: 32 },
      });
      expect(resvg.render().asPng()).toEqual(
        readFileSync(join(iconRoot, "32x32.png")),
      );
      for (const [name, size] of [
        ["icon.png", 1024],
        ["128x128.png", 128],
        ["32x32.png", 32],
      ] as const) {
        const png = readFileSync(join(iconRoot, name));
        expect(png.toString("ascii", 12, 16)).toBe("IHDR");
        expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([
          size,
          size,
        ]);
      }
    } finally {
      window.close();
    }
  });

  it("AC-022-06 keeps workspace popovers visible after editor CSS loads and dismisses them by click or Escape", async () => {
    const ui = await renderWorkspace();
    try {
      const style = ui.window.document.createElement("style");
      const hidesMenu = (source: string) =>
        source.match(/([^{}]+)\{[^{}]*visibility: hidden;[^{}]*\}/g) ?? [];
      // JSDOM omits some modern blocks from the full stylesheet. Load the
      // editor's visibility rules after the shell, as the lazy chunk does.
      style.textContent = hidesMenu(editorCss)
        .filter((rule) => rule.includes(".lyo-menu"))
        .join("\n");
      ui.window.document.head.append(style);
      const tools = ui.select<HTMLButtonElement>(
        '.lyo-tools button[aria-haspopup="menu"]',
      );
      const row = ui.select<HTMLButtonElement>(".lyo-tree-menu");
      for (const anchor of [tools, row]) {
        expect(anchor.closest("[data-tauri-drag-region]")).toBeNull();
        const query = () =>
          ui.host.querySelector<HTMLElement>(".lyo-layer .lyo-page-actions");
        await ui.click(anchor);
        const menu = query();
        if (!menu) throw new Error("Workspace menu did not open");
        expect(ui.window.getComputedStyle(menu).visibility).toBe("visible");
        expect(menu.style.left).not.toBe("");
        expect(menu.contains(ui.window.document.activeElement)).toBe(true);
        await ui.key(ui.window.document.activeElement ?? menu, "Escape");
        expect(query()).toBeNull();
        await ui.click(anchor);
        await ui.click(anchor);
        expect(query()).toBeNull();
        await ui.click(anchor);
        await act(async () => {
          ui.select(".lyo-status").dispatchEvent(
            new ui.window.MouseEvent("pointerdown", { bubbles: true }),
          );
        });
        expect(query()).toBeNull();
      }
    } finally {
      await act(async () => ui.root.unmount());
      ui.window.close();
    }
  });

  it("AC-044-02 announces the sync failure reason and clears it after recovery", async () => {
    const ui = await renderWorkspace(async (bridge) => {
      await bridge.saveKoofrSyncConfig("user", "pass", "space");
      const status = await bridge.getVaultStatus();
      vi.spyOn(bridge, "getVaultStatus").mockResolvedValue({
        ...status,
        sync_state: "synced",
        pending_outbox: 0,
      });
    });
    try {
      const pill = ui.select(".lyo-sync-pill");
      expect(pill.getAttribute("aria-live")).toBe("polite");
      expect(pill.getAttribute("aria-label")).toBe("已同步");
      const trigger = vi.spyOn(ui.bridge, "triggerSync");
      trigger.mockRejectedValueOnce(new Error("同步连接不可用"));
      await ui.click(pill);
      await ui.click(ui.select(".lyo-sync-hero button"));
      expect(pill.dataset.state).toBe("error");
      // The visible label stays short; the reason rides on the accessible name.
      expect(pill.textContent).toBe("同步失败");
      expect(pill.getAttribute("aria-label")).toBe(
        "同步失败（同步连接不可用）",
      );
      trigger.mockRejectedValueOnce(new Error("Koofr 令牌失效"));
      await ui.click(ui.select(".lyo-sync-hero button"));
      expect(pill.getAttribute("aria-label")).toBe(
        "同步失败（Koofr 令牌失效）",
      );
      await ui.click(ui.select(".lyo-sync-hero button"));
      expect(pill.dataset.state).toBe("synced");
      expect(pill.getAttribute("aria-label")).toBe("已同步");
    } finally {
      await act(async () => ui.root.unmount());
      ui.window.close();
    }
  });

  it("AC-044-03 announces a skeleton while the history panel loads", async () => {
    const ui = await renderWorkspace(async (bridge) => {
      const [first] = await bridge.listPages();
      if (first) await bridge.recordPageOpened(first.doc_id);
    });
    try {
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(ui.bridge, "listRevisions").mockImplementation(async () => {
        await gate;
        return [];
      });
      await ui.click(ui.select('button[aria-label="历史版本"]'));
      const skeleton = ui.select(".lyo-skeleton--dialog");
      expect(skeleton.getAttribute("role")).toBe("status");
      expect(skeleton.textContent).toContain("正在加载");
      release();
      await act(async () => {
        await gate;
      });
      await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(ui.host.querySelector(".lyo-skeleton--dialog")).toBeNull();
      expect(ui.select(".lyo-overlay-empty").textContent).toContain(
        "尚无历史版本",
      );
      expect(css).toContain(".lyo-skeleton");
      expect(css).toContain("var(--lyo-surface-sunken)");
    } finally {
      await act(async () => ui.root.unmount());
      ui.window.close();
    }
  });

  it("AC-044-03 announces document and outline skeletons while a page opens", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ui = await renderWorkspace(async (bridge) => {
      const [first] = await bridge.listPages();
      if (!first) return;
      await bridge.recordPageOpened(first.doc_id);
      const bytes = await bridge.loadDocumentSnapshotBytes(first.doc_id);
      vi.spyOn(bridge, "loadDocumentSnapshotBytes").mockImplementation(
        async () => {
          await gate;
          return bytes;
        },
      );
    });
    try {
      const documentSkeleton = ui.select(".lyo-skeleton--document");
      expect(documentSkeleton.getAttribute("role")).toBe("status");
      expect(documentSkeleton.textContent).toContain("正在加载正文");
      const panelSkeleton = ui.select(".lyo-skeleton--panel");
      expect(panelSkeleton.getAttribute("role")).toBe("status");
      expect(ui.select(".lyo-right").getAttribute("aria-busy")).toBe("true");
      release();
      for (let round = 0; round < 6; round += 1) {
        await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      }
      expect(ui.host.querySelector(".lyo-skeleton--document")).toBeNull();
      expect(ui.host.querySelector(".lyo-skeleton--panel")).toBeNull();
      expect(ui.select("[data-page]").dataset.page).toBe(ui.page);
      expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    } finally {
      await act(async () => ui.root.unmount());
      ui.window.close();
    }
  });

  it("AC-044-04 keeps the PlantUML sandbox unminified with a recorded reason and a chunk warning policy", () => {
    const vite = read("apps/lyo-app/vite.config.ts");
    expect(vite).toContain("minify: false");
    expect(vite).toContain("miscompiles labels in the TeaVM JS");
    expect(vite).toContain("chunkSizeWarningLimit");
    expect(vite).toContain("checkStartup");
    expect(vite).toContain("plantuml-sandbox.js");
    // A hand-rolled whitespace compactor was measured at 0.2% and rejected.
    expect(vite).not.toContain("compactPlantUmlScript");
  });

  it("AC-044-05 keeps reduced-motion and offline startup guards alongside the polish", () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(css).toContain(".lyo-skeleton__line");
    expect(uiSource).toContain('import("@lyo/diagrams/src/index")');
    expect(uiSource).toContain('aria-live="polite"');
  });
});
