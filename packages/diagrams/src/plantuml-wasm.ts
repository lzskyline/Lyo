/// <reference path="./plantuml.d.ts" />
import wasmUrl from "@plantuml/core/plantuml.wasm?url&inline";

export function plantUmlWasmBytes() {
  const base64 = wasmUrl.slice(wasmUrl.indexOf(",") + 1);
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}
