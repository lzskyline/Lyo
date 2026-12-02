export type PlantUmlResult = {
  svg: string;
  runtime: "wasm-gc" | "js-fallback";
};

type RenderRequest = {
  type: "lyo:plantuml:render";
  id: string;
  source: string;
  dark: boolean;
};
type RenderReply =
  | ({ type: "lyo:plantuml:result"; id: string } & PlantUmlResult)
  | { type: "lyo:plantuml:result"; id: string; error: string };

export const PLANTUML_READY = "lyo:plantuml:ready";

function isRenderRequest(value: unknown): value is RenderRequest {
  const message = value as Partial<RenderRequest> | null;
  return (
    message?.type === "lyo:plantuml:render" &&
    typeof message.id === "string" &&
    typeof message.source === "string" &&
    typeof message.dark === "boolean"
  );
}

export function servePlantUmlSandbox(
  frame: Window,
  render: (source: string, dark: boolean) => Promise<PlantUmlResult>,
) {
  frame.addEventListener("message", async (event) => {
    if (event.source !== frame.parent || !isRenderRequest(event.data)) return;
    const { id, source, dark } = event.data;
    const envelope = { type: "lyo:plantuml:result", id } as const;
    let reply: RenderReply;
    try {
      reply = { ...envelope, ...(await render(source, dark)) };
    } catch (error) {
      reply = {
        ...envelope,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    frame.parent.postMessage(reply, "*");
  });
  frame.parent.postMessage({ type: PLANTUML_READY }, "*");
}

type Pending = {
  source: string;
  dark: boolean;
  finish: (reply: PlantUmlResult | Error) => void;
};

export class PlantUmlSandboxHost {
  private readonly frame: HTMLIFrameElement;
  private readonly pending = new Map<string, Pending>();
  private ready = false;
  private disposed = false;

  constructor(
    private readonly window: Window,
    private readonly timeoutMs = 10_000,
  ) {
    const document = window.document;
    this.frame = document.createElement("iframe");
    this.frame.setAttribute("sandbox", "allow-scripts");
    this.frame.referrerPolicy = "no-referrer";
    this.frame.hidden = true;
    this.frame.src = "plantuml-sandbox.html";
    window.addEventListener("message", this.onMessage);
    document.body.append(this.frame);
  }

  private readonly onMessage = (event: MessageEvent) => {
    if (
      event.source !== this.frame.contentWindow ||
      (event.origin !== "null" && event.origin !== "")
    )
      return;
    const reply = event.data as
      | (RenderReply | { type: typeof PLANTUML_READY })
      | null;
    if (reply?.type === PLANTUML_READY) {
      if (this.ready) return;
      this.ready = true;
      for (const [id, request] of this.pending)
        this.send(id, request.source, request.dark);
    } else if (
      reply?.type === "lyo:plantuml:result" &&
      typeof reply.id === "string"
    ) {
      const request = this.pending.get(reply.id);
      if (!request) return;
      if ("error" in reply && typeof reply.error === "string")
        request.finish(new Error(reply.error));
      else if (
        "svg" in reply &&
        typeof reply.svg === "string" &&
        (reply.runtime === "wasm-gc" || reply.runtime === "js-fallback")
      ) {
        request.finish({ svg: reply.svg, runtime: reply.runtime });
      }
    }
  };

  private send(id: string, source: string, dark: boolean) {
    const request: RenderRequest = {
      type: "lyo:plantuml:render",
      id,
      source,
      dark,
    };
    this.frame.contentWindow?.postMessage(request, "*");
  }

  async render(
    source: string,
    darkOrSignal: boolean | AbortSignal = false,
    signal?: AbortSignal,
  ): Promise<PlantUmlResult> {
    if (this.disposed) throw new Error("PlantUML sandbox disposed");
    const dark = typeof darkOrSignal === "boolean" ? darkOrSignal : false;
    const activeSignal =
      typeof darkOrSignal === "boolean" ? signal : darkOrSignal;
    const abortError = () =>
      new DOMException("PlantUML render cancelled", "AbortError");
    if (activeSignal?.aborted) throw abortError();
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (result: PlantUmlResult | Error) => {
        clearTimeout(timer);
        activeSignal?.removeEventListener("abort", abort);
        this.pending.delete(id);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      const abort = () => finish(abortError());
      const timer = setTimeout(
        () => finish(new Error("PlantUML sandbox timed out")),
        this.timeoutMs,
      );
      this.pending.set(id, { source, dark, finish });
      activeSignal?.addEventListener("abort", abort, { once: true });
      if (this.ready) this.send(id, source, dark);
    });
  }

  dispose() {
    this.disposed = true;
    this.window.removeEventListener("message", this.onMessage);
    this.frame.remove();
    for (const request of this.pending.values())
      request.finish(new Error("PlantUML sandbox disposed"));
  }
}
