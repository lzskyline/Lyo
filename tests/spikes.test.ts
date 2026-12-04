import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  diagramCacheKey,
  diagramVersions,
  plantUmlSandboxAttributes,
  plantUmlSandboxCsp,
  renderDiagram,
  sanitizeSvg,
} from "../packages/diagrams/src/index";
import {
  createLoroSession,
  ImeRemoteUpdateQueue,
  measureKeyTransactionP95,
  runTableConvergenceSpike,
  verifyLocalUndoIsolation,
  verifyUnknownNodeRoundTrip,
} from "../packages/editor/src/index";
import { perfBudget } from "./perf-budget";

// AC-002-01: Loro/ProseMirror convergence, undo isolation, unknown nodes, IME, and p95.
describe("F-002 spike ① (AC-002-01)", () => {
  it("converges 200 deterministic concurrent table operations", () => {
    const result = runTableConvergenceSpike(200);
    console.info(
      `metric loro_convergence=${result.converged}/${result.rounds}`,
    );
    expect(result).toEqual({
      rounds: 200,
      converged: 200,
    });
  });

  it("keeps undo local to the current peer", () => {
    expect(verifyLocalUndoIsolation()).toBe(true);
  });

  it("round-trips unknown nodes without dropping their payload", () => {
    expect(verifyUnknownNodeRoundTrip()).toBe(true);
  });

  it("defers remote updates for the duration of IME composition", () => {
    const local = createLoroSession("5001");
    const remote = createLoroSession("5002");
    remote.doc.getText("text").insert(0, "远端");
    remote.doc.commit();
    const queue = new ImeRemoteUpdateQueue(local.doc);
    queue.compositionStart();
    queue.receive(remote.doc.export({ mode: "update" }));
    expect(queue.pendingCount()).toBe(1);
    expect(local.doc.getText("text").toString()).toBe("");
    expect(queue.compositionEnd()).toBe(1);
    expect(local.doc.getText("text").toString()).toBe("远端");
  });

  it("keeps the 15 KB key transaction p95 within the spike budget", () => {
    const p95 = measureKeyTransactionP95(100);
    console.info(`metric editor_key_p95_ms=${p95.toFixed(3)}`);
    expect(p95).toBeLessThan(perfBudget(8));
  });
});

function installDiagramDom(): JSDOM {
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "file:///lyo-spike.html",
  });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("location", dom.window.location);
  vi.stubGlobal("XMLSerializer", dom.window.XMLSerializer);
  vi.stubGlobal("CSSStyleSheet", dom.window.CSSStyleSheet);
  // jsdom supplies the DOM and CSS parser but has no text layout engine.
  Object.defineProperty(dom.window.HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => ({
      font: "",
      measureText: () => ({ width: 10 }),
    }),
  });
  Object.defineProperty(dom.window.SVGElement.prototype, "getBBox", {
    configurable: true,
    value: () => ({ x: 0, y: 0, width: 10, height: 10 }),
  });
  Object.defineProperty(
    dom.window.SVGElement.prototype,
    "getComputedTextLength",
    {
      configurable: true,
      value: () => 10,
    },
  );
  return dom;
}

// AC-002-02: Mermaid/PlantUML stay offline, sanitize SVG, and meet cold/warm budgets.
describe("F-002 spike ② (AC-002-02)", () => {
  let dom: JSDOM;
  const blockedFetch = vi.fn(() => Promise.reject(new Error("Offline test")));

  beforeEach(() => {
    dom = installDiagramDom();
    vi.stubGlobal("fetch", blockedFetch);
    vi.stubGlobal("XMLHttpRequest", dom.window.XMLHttpRequest);
    vi.spyOn(dom.window.XMLHttpRequest.prototype, "send").mockImplementation(
      () => {
        throw new Error("Offline test");
      },
    );
  });

  afterEach(() => {
    try {
      expect(blockedFetch).not.toHaveBeenCalled();
      expect(dom.window.XMLHttpRequest.prototype.send).not.toHaveBeenCalled();
    } finally {
      blockedFetch.mockClear();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });

  it("sanitizes SVG with DOMPurify's SVG profile", async () => {
    const clean = await sanitizeSvg(
      '<svg><script>alert(1)</script><path d="M0 0"/></svg>',
    );
    expect(clean).not.toContain("script");
    expect(clean).toContain("<path");
  });

  it("renders Mermaid as sanitized SVG without foreignObject", async () => {
    const result = await renderDiagram(
      "mermaid",
      "flowchart TD\n  A[Alpha] --> B[Beta]",
      { id: "ac-002-02-mermaid" },
    );
    expect(result.offline).toBe(true);
    const svg = new dom.window.DOMParser().parseFromString(
      result.svg,
      "image/svg+xml",
    ).documentElement;
    expect(svg.localName).toBe("svg");
    expect(
      [...svg.querySelectorAll("text")].map((label) => label.textContent),
    ).toEqual(["Alpha", "Beta"]);
    expect(svg.querySelector("foreignObject, script")).toBeNull();
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
    console.info(`metric mermaid_cold_ms=${result.elapsedMs.toFixed(3)}`);
  });

  it("renders PlantUML sequence and class diagrams through the local fallback", async () => {
    vi.spyOn(WebAssembly, "validate").mockReturnValue(false);
    const layoutNotice = vi.spyOn(console, "info").mockImplementation(() => {});
    const cold = await renderDiagram(
      "plantuml",
      "@startuml\nAlice -> Bob : hello\n@enduml",
    );
    const warm = await renderDiagram(
      "plantuml",
      "@startuml\nclass Alpha\nclass Beta\nAlpha --> Beta\n@enduml",
    );
    layoutNotice.mockRestore();
    const parser = new dom.window.DOMParser();
    for (const [result, labels] of [
      [cold, ["Alice", "Bob", "hello"]],
      [warm, ["Alpha", "Beta"]],
    ] as const) {
      expect(result.offline).toBe(true);
      expect(result.plantUmlRuntime).toBe("js-fallback");
      const svg = parser.parseFromString(
        result.svg,
        "image/svg+xml",
      ).documentElement;
      expect(svg.localName).toBe("svg");
      const renderedLabels = [...svg.querySelectorAll("text")].map(
        (label) => label.textContent,
      );
      expect(renderedLabels).toEqual(expect.arrayContaining(labels));
    }
    console.info(
      `metric plantuml_cold_ms=${cold.elapsedMs.toFixed(3)} plantuml_warm_ms=${warm.elapsedMs.toFixed(3)}`,
    );
    expect(cold.elapsedMs).toBeLessThanOrEqual(perfBudget(3_000));
    expect(warm.elapsedMs).toBeLessThanOrEqual(perfBudget(300));
  });

  it("keeps the PlantUML sandbox CSP free of unsafe-eval", () => {
    expect(plantUmlSandboxCsp()).not.toContain("'unsafe-eval'");
    expect(plantUmlSandboxAttributes()).toContain('sandbox="allow-scripts"');
    expect(diagramVersions).toEqual({
      mermaid: "12.4.0",
      plantuml: "1.2026.10",
    });
  });

  it("uses the fixed cache key fields", async () => {
    const first = await diagramCacheKey("mermaid", "flowchart TD\n A-->B");
    const second = await diagramCacheKey("mermaid", "flowchart TD\n A-->C");
    const canonical = await diagramCacheKey(
      "mermaid",
      "12.4.0",
      "default",
      "system",
      "flowchart TD\n A-->B",
    );
    expect(first).toHaveLength(64);
    expect(second).not.toBe(first);
    expect(canonical).toBe(first);
  });
});
