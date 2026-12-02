declare module "@plantuml/core" {
  export function renderToString(
    lines: string[],
    onSuccess: (svg: string) => void,
    onError: (message: string) => void,
    options?: { dark?: boolean },
  ): void;
}

declare module "@plantuml/core/plantuml-wasm.js" {
  export function isWasmGCSupported(): boolean;
  export function ready(options?: { wasm: Uint8Array }): Promise<void>;
  export function renderToString(
    lines: string[],
    onSuccess: (svg: string) => void,
    onError: (message: string) => void,
    options?: { dark?: boolean },
  ): void;
}

declare module "@plantuml/core/plantuml.wasm?url&inline" {
  const wasmUrl: string;
  export default wasmUrl;
}
