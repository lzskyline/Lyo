import { PlantUmlSandboxHost } from "./plantuml-protocol";

export { PlantUmlSandboxHost } from "./plantuml-protocol";

export type DiagramEngine = "mermaid" | "plantuml";
export type DiagramTheme = "default" | "dark";

export type DiagramRenderOptions = {
  theme?: DiagramTheme;
  fontStack?: string;
  id?: string;
  signal?: AbortSignal;
};
export type DiagramRenderRequest = {
  engine: DiagramEngine;
  source: string;
  theme?: DiagramTheme;
  fontStack?: string;
};
export type DiagramRenderResult = {
  engine: DiagramEngine;
  svg: string;
  elapsedMs: number;
  offline: true;
  plantUmlRuntime?: "js-fallback" | "wasm-gc";
};
export type DiagramRenderOutput = DiagramRenderResult & {
  fromCache: boolean;
  cacheKey: string;
};
export type DiagramCache = {
  getDiagramSvg(cacheKey: string): Promise<string | null | undefined>;
  putDiagramSvg(cacheKey: string, engine: string, svg: string): Promise<void>;
  pruneDiagramCache(maxEntries: number): Promise<number>;
};

const plantUmlHosts = new WeakMap<Window, PlantUmlSandboxHost>();

const CACHE_VERSION: Record<DiagramEngine, string> = {
  mermaid: "12.4.0",
  plantuml: "1.2026.10",
};
let mermaidQueue: Promise<unknown> = Promise.resolve();
let mermaidId = 0;

function abortIfNeeded(signal?: AbortSignal) {
  if (signal?.aborted)
    throw new DOMException("Diagram render cancelled", "AbortError");
}

export async function renderDiagram(
  engine: DiagramEngine,
  source: string,
  options: DiagramRenderOptions = {},
): Promise<DiagramRenderResult> {
  abortIfNeeded(options.signal);
  const started = performance.now();
  if (engine === "mermaid") {
    // Mermaid renders through a shared configuration and a temporary live SVG.
    // Image nodes and CSS resource references can load before sanitization.
    const resourceLine = source
      .split("\n")
      .findIndex((line) =>
        /(?:\bimg["']?\s*:|<\s*(?:img|image)\b|\burl\s*\(|@import\b|image-set\s*\()/i.test(
          line,
        ),
      );
    if (resourceLine >= 0)
      throw new Error(
        `Mermaid image or CSS resource is unavailable offline on line ${resourceLine + 1}`,
      );
    const task = mermaidQueue.then(async () => {
      abortIfNeeded(options.signal);
      const { default: mermaid } = await import("mermaid");
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: options.theme ?? "default",
        htmlLabels: false,
        flowchart: { htmlLabels: false },
        suppressErrorRendering: true,
        ...(options.fontStack && options.fontStack !== "system"
          ? { fontFamily: options.fontStack }
          : {}),
        secure: [
          "secure",
          "securityLevel",
          "startOnLoad",
          "maxTextSize",
          "maxEdges",
          "htmlLabels",
          "flowchart",
          "theme",
          "themeCSS",
          "themeVariables",
          "fontFamily",
        ],
      });
      return mermaid.render(options.id ?? `lyo-diagram-${++mermaidId}`, source);
    });
    mermaidQueue = task.catch(() => undefined);
    const rendered = await task;
    if (/<foreignobject\b/i.test(rendered.svg))
      throw new Error("Mermaid output contained a foreignObject element");
    abortIfNeeded(options.signal);
    return {
      engine,
      svg: await sanitizeSvg(rendered.svg),
      elapsedMs: performance.now() - started,
      offline: true,
    };
  }
  const window = globalThis.window;
  const useSandbox =
    window?.document.body && !/jsdom/i.test(window.navigator.userAgent);
  let result: Awaited<ReturnType<PlantUmlSandboxHost["render"]>>;
  if (useSandbox) {
    const host = plantUmlHosts.get(window) ?? new PlantUmlSandboxHost(window);
    plantUmlHosts.set(window, host);
    result = await host.render(
      source,
      options.theme === "dark",
      options.signal,
    );
  } else {
    const { renderPlantUmlJs } = await import("./plantuml-runtime");
    result = await renderPlantUmlJs(source, options.theme === "dark");
  }
  abortIfNeeded(options.signal);
  // PlantUML reports syntax errors through the success callback as an error
  // diagram. Distinguish that metadata from user-authored diagram labels.
  const errorLine = result.svg.match(
    /<text\b[^>]*>\[From textarea \(line (\d+)\) \]<\/text>/i,
  )?.[1];
  if (errorLine && /<text\b[^>]*>\s*Syntax Error/i.test(result.svg))
    throw new Error(`PlantUML syntax error on line ${errorLine}`);
  return {
    engine,
    svg: await sanitizeSvg(result.svg),
    elapsedMs: performance.now() - started,
    offline: true,
    plantUmlRuntime: result.runtime,
  };
}

export async function sanitizeSvg(svg: string): Promise<string> {
  const window = globalThis.window;
  if (!window) throw new Error("SVG sanitization requires a DOM");
  const module = await import("dompurify");
  const purifier = module.default(window);
  purifier.addHook("uponSanitizeAttribute", (_node, attribute) => {
    const value = attribute.attrValue.trim();
    if (/^(?:xlink:)?href$/i.test(attribute.attrName)) {
      attribute.keepAttr =
        /^#[\w:.-]+$/.test(value) ||
        /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(value);
    }
    if (/^on/i.test(attribute.attrName)) attribute.keepAttr = false;
  });
  return purifier.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ["script", "foreignObject"],
    FORBID_ATTR: ["srcdoc"],
    RETURN_TRUSTED_TYPE: false,
  }) as string;
}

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
  const canonical = typeof themeOrOptions === "string" && source !== undefined;
  const payload = canonical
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
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(payload),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function parseDiagramErrorLine(
  engine: DiagramEngine,
  message: string,
): number | undefined {
  const patterns = [/\bline\s*[:#]?\s*(\d+)/i];
  if (engine === "plantuml") patterns.push(/(?:^|\s)@(\d+)\b/);
  for (const pattern of patterns) {
    const match = message.match(pattern);
    const line = match?.[1] ? Number(match[1]) : undefined;
    if (line && Number.isFinite(line)) return line;
  }
  return undefined;
}

export function createDiagramRenderer(
  cache: DiagramCache,
  options: {
    maxEntries?: number;
    fontStack?: string;
    render?: typeof renderDiagram;
  } = {},
) {
  const maxEntries = options.maxEntries ?? 500;
  const render = options.render ?? renderDiagram;
  return async (
    request: DiagramRenderRequest,
  ): Promise<DiagramRenderOutput> => {
    const theme = request.theme ?? "default";
    const fontStack = request.fontStack ?? options.fontStack ?? "system";
    const cacheKey = await diagramCacheKey(
      request.engine,
      CACHE_VERSION[request.engine],
      theme,
      fontStack,
      request.source,
    );
    const cached = await cache.getDiagramSvg(cacheKey);
    if (cached)
      return {
        engine: request.engine,
        svg: await sanitizeSvg(cached),
        elapsedMs: 0,
        offline: true,
        fromCache: true,
        cacheKey,
      };
    const result = await render(request.engine, request.source, {
      theme,
      fontStack,
    });
    await cache.putDiagramSvg(cacheKey, request.engine, result.svg);
    await cache.pruneDiagramCache(maxEntries);
    return { ...result, fromCache: false, cacheKey };
  };
}

export function plantUmlSandboxCsp(): string {
  return "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data:;";
}
export function plantUmlSandboxAttributes(): string {
  return 'sandbox="allow-scripts" referrerpolicy="no-referrer"';
}
export const diagramVersions = Object.freeze({ ...CACHE_VERSION });
