export class SerialBridgeRequests<Request extends object> {
  readonly #pending: Request[] = [];
  #active: Request | undefined;
  #draining = false;

  constructor(private readonly dispatch: (request: Request) => void) {}

  get active(): Request | undefined {
    return this.#active;
  }

  get waiting(): readonly Request[] {
    return this.#pending;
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
