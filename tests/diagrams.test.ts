import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "../apps/lyo-app/node_modules/react";
import { createRoot } from "../apps/lyo-app/node_modules/react-dom/client";
import {
  createDiagramRenderer,
  diagramCacheKey,
  PlantUmlSandboxHost,
  parseDiagramErrorLine,
  plantUmlSandboxCsp,
  renderDiagram,
  sanitizeSvg,
} from "../packages/diagrams/src/index";
import {
  PLANTUML_READY,
  servePlantUmlSandbox,
} from "../packages/diagrams/src/plantuml-protocol";
import { createLoroSession } from "../packages/editor/src";
import { LyoEditor } from "../packages/editor/src/LyoEditor";
import {
  InMemoryHostBridge,
  TauriHostBridge,
} from "../packages/host-bridge/src";

const mermaidSource = "flowchart TD\n  A[Alpha] --> B[Beta]";
const plantUmlSource = "@startuml\nAlice -> Bob : hello\n@enduml";
const svg = "<svg><text>preview</text></svg>";

let dom: JSDOM;
beforeEach(() => {
  dom = new JSDOM("<!doctype html><body></body>", {
    url: "file:///lyo-diagrams.html",
  });
  for (const key of [
    "document",
    "location",
    "XMLSerializer",
    "CSSStyleSheet",
    "MutationObserver",
  ] as const)
    vi.stubGlobal(key, dom.window[key]);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(dom.window.HTMLCanvasElement.prototype, "getContext", {
    value: () => ({ measureText: () => ({ width: 10 }) }),
  });
  Object.defineProperties(dom.window.SVGElement.prototype, {
    getBBox: { value: () => ({ x: 0, y: 0, width: 10, height: 10 }) },
    getComputedTextLength: { value: () => 10 },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  dom.window.close();
});

describe("AC-008-01 offline rendering", () => {
  it("renders Mermaid and PlantUML locally with network APIs blocked", async () => {
    const blocked = vi.fn(() => {
      throw new Error("Network blocked");
    });
    for (const key of ["fetch", "XMLHttpRequest"] as const) {
      vi.stubGlobal(key, blocked);
      Object.defineProperty(dom.window, key, { value: blocked });
    }
    const mermaid = await renderDiagram("mermaid", mermaidSource);
    const parsed = new dom.window.DOMParser().parseFromString(
      mermaid.svg,
      "image/svg+xml",
    );
    expect(parsed.documentElement.localName).toBe("svg");
    expect(
      Array.from(parsed.querySelectorAll("text"), (label) => label.textContent),
    ).toEqual(["Alpha", "Beta"]);
    expect(parsed.querySelector("foreignObject")).toBeNull();
    const plantUml = await renderDiagram("plantuml", plantUmlSource);
    expect(plantUml.svg).toContain("Alice");
    expect(plantUml.svg).toContain("hello");
    expect(plantUml.plantUmlRuntime).toBe("js-fallback");
    await expect(
      renderDiagram("plantuml", "@startuml\nnot a valid diagram\n@enduml"),
    ).rejects.toThrow("line 2");
    expect(blocked).not.toHaveBeenCalled();
  });

  it("cleans active SVG content in the main frame", async () => {
    const clean = await sanitizeSvg(
      '<svg><script>void 0</script><image href="#pic" onerror="void 0"/><a href="javascript:void(0)"><text>label</text></a></svg>',
    );
    expect(clean).toContain("label");
    expect(clean).not.toMatch(/<script|onerror|javascript:/i);
  });

  it("round-trips a message in an opaque iframe and handles errors, timeout and cancellation", async () => {
    vi.useFakeTimers();
    const host = new PlantUmlSandboxHost(dom.window as unknown as Window, 100);
    try {
      const iframe = document.querySelector("iframe");
      const frame = iframe?.contentWindow;
      if (!iframe || !frame) throw new Error("Sandbox frame missing");
      expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
      expect(iframe.referrerPolicy).toBe("no-referrer");
      const toParent = (data: unknown) =>
        dom.window.dispatchEvent(
          new dom.window.MessageEvent("message", {
            data,
            origin: "null",
            source: frame,
          }),
        );
      const toFrame = (data: unknown) =>
        frame.dispatchEvent(
          new frame.MessageEvent("message", { data, source: dom.window }),
        );
      const send = vi.spyOn(frame, "postMessage").mockImplementation(toFrame);
      vi.spyOn(frame.parent, "postMessage").mockImplementation(toParent);
      const render = vi.fn(async (source: string, dark: boolean) => {
        if (source === "bad") throw new Error("Syntax Error (line 3)");
        expect(dark).toBe(true);
        return { svg, runtime: "wasm-gc" as const };
      });
      const pending = host.render(plantUmlSource, true);
      expect(send).not.toHaveBeenCalled();
      dom.window.dispatchEvent(
        new dom.window.MessageEvent("message", {
          data: { type: PLANTUML_READY },
          origin: "null",
        }),
      );
      expect(send).not.toHaveBeenCalled();
      servePlantUmlSandbox(frame, render);
      await expect(pending).resolves.toEqual({ svg, runtime: "wasm-gc" });
      expect(render).toHaveBeenCalledWith(plantUmlSource, true);
      await expect(host.render("bad")).rejects.toThrow("line 3");
      expect(parseDiagramErrorLine("plantuml", "Syntax Error (line 3)")).toBe(
        3,
      );
      expect(parseDiagramErrorLine("mermaid", "Parse error on line 2:")).toBe(
        2,
      );
      expect(parseDiagramErrorLine("mermaid", "Unknown error")).toBeUndefined();
      send.mockImplementation(() => {});
      const timedOut = expect(host.render("timeout")).rejects.toThrow(
        "timed out",
      );
      await vi.advanceTimersByTimeAsync(100);
      await timedOut;
      const controller = new AbortController();
      const cancelled = expect(
        host.render("cancel", false, controller.signal),
      ).rejects.toMatchObject({ name: "AbortError" });
      controller.abort();
      await cancelled;
    } finally {
      host.dispose();
    }
  });
});

describe("AC-008-02 diagram cache", () => {
  it("hashes every cache key field and skips the engine on a hit", async () => {
    const cache = new InMemoryHostBridge(() => createLoroSession().doc);
    const engine = vi.fn(async () => ({
      engine: "mermaid" as const,
      svg,
      elapsedMs: 1,
      offline: true as const,
    }));
    const render = createDiagramRenderer(cache, { render: engine });
    const request = {
      engine: "mermaid" as const,
      source: mermaidSource,
      theme: "dark" as const,
      fontStack: "system",
    };
    const expected = createHash("sha256")
      .update(`mermaid|12.4.0|dark|system|${mermaidSource}`)
      .digest("hex");
    expect(
      await diagramCacheKey(
        "mermaid",
        "12.4.0",
        "dark",
        "system",
        mermaidSource,
      ),
    ).toBe(expected);
    await expect(render(request)).resolves.toMatchObject({
      cacheKey: expected,
      svg,
      fromCache: false,
    });
    await expect(render(request)).resolves.toMatchObject({
      cacheKey: expected,
      svg,
      fromCache: true,
    });
    expect(engine).toHaveBeenCalledOnce();
  });

  it("updates in-memory LRU on cache hits and delegates typed commands", async () => {
    const memory = new InMemoryHostBridge(
      () => createLoroSession().doc,
      () => 1,
    );
    await memory.putDiagramSvg("first", "mermaid", svg);
    await memory.putDiagramSvg("second", "plantuml", svg);
    expect(await memory.getDiagramSvg("first")).toBe(svg);
    expect(await memory.pruneDiagramCache(1)).toBe(1);
    expect(await memory.getDiagramSvg("second")).toBeNull();
    const mock = {
      getDiagramSvg: vi.fn(async () => svg),
      putDiagramSvg: vi.fn(async () => null),
      pruneDiagramCache: vi.fn(async () => 1),
    };
    const bridge = new TauriHostBridge(mock as never, vi.fn());
    await bridge.putDiagramSvg("key", "plantuml", svg);
    expect(await bridge.getDiagramSvg("key")).toBe(svg);
    expect(await bridge.pruneDiagramCache(500)).toBe(1);
    expect(mock.putDiagramSvg).toHaveBeenCalledWith("key", "plantuml", svg);
    expect(mock.getDiagramSvg).toHaveBeenCalledWith("key");
    expect(mock.pruneDiagramCache).toHaveBeenCalledWith(500);
  });
});

describe("AC-008-03 mounted diagram block", () => {
  it("waits for the viewport, debounces edits and keeps the previous SVG on errors", async () => {
    vi.useFakeTimers();
    let intersect: IntersectionObserverCallback | undefined;
    const observer = { observe: vi.fn(), disconnect: vi.fn() };
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          intersect = callback;
        }
        observe = observer.observe;
        disconnect = observer.disconnect;
      },
    );
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const snapshot = {
      type: "doc",
      content: [
        {
          type: "diagram",
          attrs: { engine: "mermaid", source: mermaidSource },
        },
      ],
    };
    const render = vi.fn(async (request: { source: string }) =>
      request.source === "bad"
        ? { svg: "", error: "语法错误", errorLine: 2 }
        : { svg },
    );
    const mount = (readOnly = false) =>
      act(() =>
        root.render(
          createElement(LyoEditor, {
            docId: "diagram",
            initialSnapshot: snapshot,
            renderDiagram: render,
            readOnly,
          }),
        ),
      );
    try {
      mount();
      act(() => vi.advanceTimersByTime(0));
      const textarea = host.querySelector("textarea");
      const preview = host.querySelector<HTMLElement>("[aria-label=图表预览]");
      const engine = host.querySelector<HTMLSelectElement>(
        "[aria-label=图表引擎]",
      );
      const mode = host.querySelector<HTMLSelectElement>(
        "[aria-label=图表视图]",
      );
      if (!textarea || !preview || !engine || !mode)
        throw new Error("Diagram controls missing");
      expect(render).not.toHaveBeenCalled();
      await act(async () =>
        intersect?.(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          observer as unknown as IntersectionObserver,
        ),
      );
      expect(preview.querySelector("text")?.textContent).toBe("preview");
      const input = (value: string) =>
        act(() => {
          textarea.value = value;
          textarea.dispatchEvent(
            new dom.window.Event("input", { bubbles: true }),
          );
        });
      input("draft");
      act(() => vi.advanceTimersByTime(100));
      input("bad");
      act(() => vi.advanceTimersByTime(249));
      expect(render).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(render).toHaveBeenLastCalledWith({
        engine: "mermaid",
        source: "bad",
      });
      expect(preview.querySelector("text")?.textContent).toBe("preview");
      expect(host.querySelector("[role=status]")?.textContent).toContain(
        "第 2 行",
      );
      const choose = (select: HTMLSelectElement, value: string) =>
        act(() => {
          select.value = value;
          select.dispatchEvent(
            new dom.window.Event("change", { bubbles: true }),
          );
        });
      choose(engine, "plantuml");
      input(plantUmlSource);
      await act(async () => vi.advanceTimersByTimeAsync(250));
      expect(render).toHaveBeenLastCalledWith({
        engine: "plantuml",
        source: plantUmlSource,
      });
      expect(host.querySelector("[role=status]")?.textContent).toBe("");
      choose(mode, "source");
      expect(preview.hidden).toBe(true);
      choose(mode, "preview");
      expect(textarea.hidden).toBe(true);
      choose(mode, "split");
      mount(true);
      expect(textarea.hidden).toBe(true);
      expect(engine.parentElement?.hidden).toBe(true);
      expect(preview.hidden).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

it("AC-008-04 keeps the diagram engines outside the built app entry and emits the sandbox", () => {
  const dist = new URL("../apps/lyo-app/dist/", import.meta.url);
  const index = new URL("index.html", dist);
  const sandboxPage = new URL("plantuml-sandbox.html", dist);
  const sandboxScript = new URL("plantuml-sandbox.js", dist);
  if (![index, sandboxPage, sandboxScript].every((file) => existsSync(file)))
    execFileSync("pnpm", ["--filter", "@lyo/app", "build"], { stdio: "pipe" });
  const app = readFileSync(index, "utf8");
  const entry = app.match(
    /<script\s+type="module"[^>]*\bsrc="\/?([^"]+)"/,
  )?.[1];
  if (!entry) throw new Error("Production module entry missing");
  const main = readFileSync(new URL(entry, dist), "utf8");
  expect(main).not.toMatch(
    /mermaid\.core|@plantuml\/core|PlantUMLSandbox|DOMPurify/,
  );
  const sandbox = readFileSync(sandboxPage, "utf8");
  expect(sandbox).toContain(plantUmlSandboxCsp());
  expect(sandbox).not.toContain("'unsafe-eval'");
  expect(sandbox).toContain('src="/plantuml-sandbox.js"');
  expect(readFileSync(sandboxScript, "utf8")).toContain(PLANTUML_READY);
  execFileSync(process.execPath, ["--check", fileURLToPath(sandboxScript)]);
}, 60_000);
