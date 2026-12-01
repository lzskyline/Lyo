export interface HostBridge {
  invoke<T>(command: string, payload?: unknown): Promise<T>;
}
export class InMemoryHostBridge implements HostBridge {
  private readonly handlers = new Map<string, (payload: unknown) => unknown>();
  register(command: string, handler: (payload: unknown) => unknown): void {
    this.handlers.set(command, handler);
  }
  async invoke<T>(command: string, payload?: unknown): Promise<T> {
    const handler = this.handlers.get(command);
    if (!handler) throw new Error(`Unknown host command: ${command}`);
    return handler(payload) as T;
  }
}
