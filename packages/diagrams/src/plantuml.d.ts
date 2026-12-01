declare module "@plantuml/core" {
  export function renderToString(
    lines: string[],
    onSuccess: (svg: string) => void,
    onError: (message: string) => void,
  ): void;
}

declare module "@plantuml/core/plantuml-wasm.js" {
  export function isWasmGCSupported(): boolean;
  export function ready(): Promise<void>;
  export function renderToString(
    lines: string[],
    onSuccess: (svg: string) => void,
    onError: (message: string) => void,
  ): void;
}
