import react from "@vitejs/plugin-react";
import { build, defineConfig, type Plugin } from "vite";

const bundleName = "plantuml-sandbox.js";

function plantUmlSandbox(): Plugin {
  let bundle: Promise<string> | undefined;
  function sandboxScript() {
    if (!bundle)
      bundle = (async () => {
        // An opaque-origin frame loads a classic script with embedded Wasm bytes.
        const output = await build({
          configFile: false,
          publicDir: false,
          build: {
            write: false,
            target: "esnext",
            // Esbuild's syntax minifier miscompiles labels in the TeaVM JS.
            // Measured 2026-12-05: the only size lever inside this file is
            // whitespace, and hand-rolling that is not worth 0.2% (see
            // docs/specs/044-polish-a11y-build.md §6). The real lever is the
            // inlined base64 Wasm, tracked as backlog B-19.
            minify: false,
            reportCompressedSize: false,
            rollupOptions: {
              input: "src/plantuml-sandbox.ts",
              output: { format: "iife", inlineDynamicImports: true },
            },
          },
        });
        const result = Array.isArray(output) ? output[0] : output;
        const script =
          result &&
          "output" in result &&
          result.output.find((entry) => entry.type === "chunk");
        if (!script) throw new Error("PlantUML sandbox script missing");
        return script.code;
      })();
    return bundle;
  }
  return {
    name: "plantuml-sandbox",
    async generateBundle(_options, output) {
      const visited = new Set<string>();
      const checkStartup = (file: string) => {
        if (visited.has(file)) return;
        visited.add(file);
        const chunk = output[file];
        if (chunk?.type !== "chunk") return;
        if (
          Object.keys(chunk.modules).some((id) =>
            /\/(?:mermaid|@plantuml\/core|dompurify|katex)\//.test(id),
          )
        )
          this.error(`Diagram engine in the app startup graph: ${file}`);
        for (const dependency of chunk.imports) checkStartup(dependency);
      };
      for (const entry of Object.values(output)) {
        if (
          entry.type === "chunk" &&
          entry.isEntry &&
          entry.facadeModuleId?.endsWith("/index.html")
        )
          checkStartup(entry.fileName);
      }
      this.emitFile({
        type: "asset",
        fileName: bundleName,
        source: await sandboxScript(),
      });
    },
    configureServer(server) {
      server.middlewares.use(
        `/${bundleName}`,
        async (_request, response, next) => {
          try {
            const source = await sandboxScript();
            response.setHeader("Content-Type", "application/javascript");
            response.end(source);
          } catch (error) {
            next(error);
          }
        },
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), plantUmlSandbox()],
  optimizeDeps: {
    exclude: ["loro-crdt"],
    esbuildOptions: { target: "esnext" },
  },
  resolve: { dedupe: ["react", "react-dom", "@tauri-apps/api"] },
  build: {
    // Diagram workers are intentionally large offline assets. Keep the
    // warning policy explicit instead of emitting the default 500 kB notice.
    chunkSizeWarningLimit: 4096,
    rollupOptions: {
      input: { main: "index.html", plantumlSandbox: "plantuml-sandbox.html" },
    },
  },
});
