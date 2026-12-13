import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { RetryableClose } from "../kernel/RetryableClose.js";
import { SerialTaskQueue } from "../kernel/SerialTaskQueue.js";

export class QueuedProviderClose {
  readonly #queue = new SerialTaskQueue();
  #requested = false;
  readonly #closeAttempt = new RetryableClose();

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
    return this.#queue.run(() => (this.#requested ? onClosed() : operation()));
  }

  /** Reserve a turn for a caller that must wait with its own cancellation policy. */
  reserveTurn() {
    return this.#queue.reserveTurn();
  }

  close(cleanup: () => Promise<AnalysisError | undefined>): Promise<void> {
    this.#requested = true;
    return this.#closeAttempt.run(() =>
      this.#queue.drain().then(async () => {
        const failure = await cleanup();
        if (failure !== undefined) throw failure;
      }),
    );
  }
}
