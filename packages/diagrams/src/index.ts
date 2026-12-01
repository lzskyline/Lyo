export type DiagramEngine = "mermaid" | "plantuml";

export type DiagramRenderOptions = {
  theme?: string;
  fontStack?: string;
  id?: string;
};

export type DiagramRenderResult = {
  engine: DiagramEngine;
  svg: string;
  elapsedMs: number;
  offline: true;
  plantUmlRuntime?: "js-fallback" | "wasm-gc";
};

const CACHE_VERSION: Record<DiagramEngine, string> = {
  mermaid: "12.4.0",
  plantuml: "1.2026.10",
};

/** Render Mermaid or PlantUML through a lazy, offline-only module boundary. */
export async function renderDiagram(
  engine: DiagramEngine,
  source: string,
  options: DiagramRenderOptions = {},
): Promise<DiagramRenderResult> {
  const started = performance.now();
  if (engine === "mermaid") {
    const module = await import("mermaid");
    const mermaid = module.default;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: (options.theme ?? "default") as "default",
      htmlLabels: false,
      flowchart: { htmlLabels: false },
    });
    const rendered = await mermaid.render(
      options.id ?? `lyo-${Date.now()}`,
      source,
    );
    if (rendered.svg.includes("<foreignObject")) {
      throw new Error("Mermaid htmlLabels=false produced foreignObject");
    }
    const svg = await sanitizeSvg(rendered.svg);
    return {
      engine,
      svg,
      elapsedMs: performance.now() - started,
      offline: true,
    };
  }

  let module: typeof import("@plantuml/core");
  let plantUmlRuntime: DiagramRenderResult["plantUmlRuntime"] = "js-fallback";
  try {
    const wasm = await import("@plantuml/core/plantuml-wasm.js");
    if (wasm.isWasmGCSupported()) {
      await wasm.ready();
      module = wasm;
      plantUmlRuntime = "wasm-gc";
    } else {
      module = await import("@plantuml/core");
    }
  } catch {
    module = await import("@plantuml/core");
  }
  const svg = await new Promise<string>((resolve, reject) => {
    module.renderToString(
      source.split("\n"),
      (value: string) => resolve(value),
      (error: string) => reject(new Error(error)),
    );
  });
  return {
    engine,
    svg: await sanitizeSvg(svg),
    elapsedMs: performance.now() - started,
    offline: true,
    plantUmlRuntime,
  };
}

/** Sanitize SVG output in a browser/iframe DOM using DOMPurify's SVG profile. */
export async function sanitizeSvg(svg: string): Promise<string> {
  const candidate = globalThis as typeof globalThis & {
    window?: Window;
  };
  if (candidate.window === undefined) {
    throw new Error("SVG sanitization requires a DOM");
  }
  const module = await import("dompurify");
  const purifier = module.default(candidate.window);
  return purifier.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    RETURN_TRUSTED_TYPE: false,
  });
}

/** Stable cache key required by the diagrams package contract.
 *
 * The five-argument form is the canonical contract. The two-argument form
 * remains available for callers that want the package's pinned engine
 * version and default rendering options.
 */
export async function diagramCacheKey(
  engine: DiagramEngine,
  version: string,
  theme: string,
  fontStack: string,
  source: string,
): Promise<string>;
export async function diagramCacheKey(
  engine: DiagramEngine,
  source: string,
  options?: DiagramRenderOptions,
): Promise<string>;
export async function diagramCacheKey(
  engine: DiagramEngine,
  versionOrSource: string,
  themeOrOptions: string | DiagramRenderOptions = "default",
  fontStack = "system",
  source?: string,
): Promise<string> {
  const isCanonical =
    typeof themeOrOptions === "string" && source !== undefined;
  const payload = isCanonical
    ? [engine, versionOrSource, themeOrOptions, fontStack, source].join("|")
    : [
        engine,
        CACHE_VERSION[engine],
        typeof themeOrOptions === "string"
          ? themeOrOptions
          : (themeOrOptions.theme ?? "default"),
        typeof themeOrOptions === "string"
          ? fontStack
          : (themeOrOptions.fontStack ?? "system"),
        versionOrSource,
      ].join("|");
  const encoded = new TextEncoder().encode(payload);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** CSP contract for a sandboxed PlantUML iframe. */
export function plantUmlSandboxCsp(): string {
  return "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:;";
}

/** The iframe boundary used by the browser host. */
export function plantUmlSandboxAttributes(): string {
  return 'sandbox="allow-scripts" referrerpolicy="no-referrer"';
}

export const diagramVersions = Object.freeze({ ...CACHE_VERSION });
