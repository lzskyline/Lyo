export const SAVE_DELAY_MS = 300;

type Update = {
  /** Bytes, or a reader that produces the newest cumulative update on demand. */
  bytes: Uint8Array | (() => Uint8Array);
  batch: string;
};

export class DocumentSave {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queued: Update | undefined;
  private retry: Update | undefined;
  private running: Promise<void> | undefined;

  constructor(
    private readonly persist: (update: {
      bytes: Uint8Array;
      batch: string;
    }) => Promise<void>,
    private readonly report: (error: unknown) => void,
  ) {}

  enqueue(bytes: Update["bytes"]) {
    // LyoEditor exports the full causal history on each update, so only the
    // newest one matters. A reader keeps that export off the typing path.
    this.queued = { bytes, batch: crypto.randomUUID() };
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => void this.flush().catch(this.report),
      SAVE_DELAY_MS,
    );
  }

  get pending() {
    return Boolean(this.queued || this.retry || this.running);
  }

  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.running ??= this.drain().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async drain() {
    while (this.retry || this.queued) {
      const update = this.retry ?? this.queued;
      if (!update) return;
      if (!this.retry) this.queued = undefined;
      this.retry = update;
      const bytes =
        typeof update.bytes === "function" ? update.bytes() : update.bytes;
      await this.persist({ bytes, batch: update.batch });
      this.retry = undefined;
    }
  }
}
