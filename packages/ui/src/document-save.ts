export const SAVE_DELAY_MS = 300;

type Update = { bytes: Uint8Array; batch: string };

export class DocumentSave {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queued: Update | undefined;
  private retry: Update | undefined;
  private running: Promise<void> | undefined;

  constructor(
    private readonly persist: (update: Update) => Promise<void>,
    private readonly report: (error: unknown) => void,
  ) {}

  enqueue(bytes: Uint8Array) {
    // LyoEditor exports the full causal history on each update.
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
      await this.persist(update);
      this.retry = undefined;
    }
  }
}
