import type { BridgeRequestActivity } from "./BridgeRequestActivity.js";

export class SerialBridgeRequests<Request extends { readonly method: string }> {
  readonly #pending: Request[] = [];
  #active: Request | undefined;
  #draining = false;

  #admitted:
    | { readonly requestId: number; readonly startedAt: number }
    | undefined;

  constructor(
    private readonly dispatch: (request: Request) => void,
    private readonly callerState: (
      request: Request,
    ) => BridgeRequestActivity["callerState"] | null,
  ) {}

  get active(): Request | undefined {
    return this.#active;
  }

  hasWaiting(matches: (request: Request) => boolean): boolean {
    return this.#pending.some(matches);
  }

  admit(request: Request, requestId: number): void {
    if (this.#active === request)
      this.#admitted = { requestId, startedAt: performance.now() };
  }

  endActivity(request: Request): void {
    if (this.#active === request) this.#admitted = undefined;
  }

  activity(): BridgeRequestActivity | null {
    if (this.#active === undefined || this.#admitted === undefined) return null;
    const callerState = this.callerState(this.#active);
    if (callerState === null) return null;
    const { requestId, startedAt } = this.#admitted;
    return {
      requestId,
      operation: this.#active.method,
      elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
      callerState,
      queuedRequests: this.#pending.length,
    };
  }

  enqueue(request: Request, onQueued?: (ahead: number) => void): void {
    const ahead = this.#pending.length + (this.#active === undefined ? 0 : 1);
    this.#pending.push(request);
    if (ahead > 0) onQueued?.(ahead);
    this.#drain();
  }

  removeWaiting(request: Request): boolean {
    const index = this.#pending.indexOf(request);
    if (index < 0) return false;
    this.#pending.splice(index, 1);
    return true;
  }

  takeWaiting(): Request[] {
    return this.#pending.splice(0);
  }

  release(request: Request): void {
    if (this.#active !== request) return;
    this.#admitted = undefined;
    this.#active = undefined;
    this.#drain();
  }

  #drain(): void {
    if (this.#draining || this.#active !== undefined) return;
    this.#draining = true;
    try {
      while (this.#active === undefined) {
        const request = this.#pending.shift();
        if (request === undefined) return;
        this.#active = request;
        this.dispatch(request);
      }
    } finally {
      this.#draining = false;
    }
  }
}
