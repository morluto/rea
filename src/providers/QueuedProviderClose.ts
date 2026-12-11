import type { AnalysisError } from "../domain/analysisErrorBase.js";

export class QueuedProviderClose {
  #tail: Promise<void> = Promise.resolve();
  #requested = false;
  #attempt: Promise<void> | undefined;

  /** Admission stays closed even when cleanup needs another attempt. */
  get requested(): boolean {
    return this.#requested;
  }

  /** Serialize work and check admission both before and after the wait. */
  run<Value>(
    operation: () => Promise<Value>,
    onClosed: () => Value,
  ): Promise<Value> {
    if (this.#requested) return Promise.resolve(onClosed());
    const pending = this.#tail.then(() =>
      this.#requested ? onClosed() : operation(),
    );
    this.#tail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  /** Reserve a turn for a caller that must wait with its own cancellation policy. */
  reserveTurn() {
    const predecessor = this.#tail;
    let releaseTurn!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    return { predecessor, releaseTurn } as const;
  }

  close(cleanup: () => Promise<AnalysisError | undefined>): Promise<void> {
    this.#requested = true;
    this.#attempt ??= this.#tail
      .then(async () => {
        const failure = await cleanup();
        if (failure !== undefined) throw failure;
      })
      .catch((cause: unknown) => {
        this.#attempt = undefined;
        throw cause;
      });
    return this.#attempt;
  }
}
