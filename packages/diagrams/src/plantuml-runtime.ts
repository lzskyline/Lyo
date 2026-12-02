/// <reference path="./plantuml.d.ts" />
import type { PlantUmlResult } from "./plantuml-protocol";

type PlantUmlModule = typeof import("@plantuml/core");
type Engine = { module: PlantUmlModule; runtime: PlantUmlResult["runtime"] };

let enginePromise: Promise<Engine> | undefined;

async function loadEngine(wasmBytes?: () => Uint8Array): Promise<Engine> {
  if (wasmBytes) {
    try {
      const wasm = await import("@plantuml/core/plantuml-wasm.js");
      if (wasm.isWasmGCSupported()) {
        await wasm.ready({ wasm: wasmBytes() });
        return { module: wasm, runtime: "wasm-gc" };
      }
    } catch {
      // Some WebViews can validate GC modules but fail to instantiate the engine.
    }
  }
  return { module: await import("@plantuml/core"), runtime: "js-fallback" };
}

function renderWithEngine(
  module: PlantUmlModule,
  source: string,
  dark: boolean,
) {
  return new Promise<string>((resolve, reject) =>
    module.renderToString(
      source.split(/\r?\n/),
      resolve,
      (error) => reject(new Error(error)),
      { dark },
    ),
  );
}

export async function renderPlantUmlJs(
  source: string,
  dark: boolean,
): Promise<PlantUmlResult> {
  const module = await import("@plantuml/core");
  return {
    svg: await renderWithEngine(module, source, dark),
    runtime: "js-fallback",
  };
}

export async function renderPlantUml(
  source: string,
  dark: boolean,
  wasmBytes?: () => Uint8Array,
): Promise<PlantUmlResult> {
  if (!enginePromise) enginePromise = loadEngine(wasmBytes);
  const engine = await enginePromise;
  try {
    return {
      svg: await renderWithEngine(engine.module, source, dark),
      runtime: engine.runtime,
    };
  } catch (error) {
    if (engine.runtime !== "wasm-gc") throw error;
    enginePromise = loadEngine();
    return renderPlantUmlJs(source, dark);
  }
}
