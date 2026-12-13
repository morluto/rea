/** Run tasks in order, including after a rejected task. */
export class SerialTaskQueue {
  #tail: Promise<void> = Promise.resolve();

  run<Value>(operation: () => Value | PromiseLike<Value>): Promise<Value> {
    const call = this.#tail.then(operation, operation);
    this.#tail = call.then(
      () => undefined,
      () => undefined,
    );
    return call;
  }

  /** Wait for the tasks already queued. */
  drain(): Promise<void> {
    return this.#tail;
  }

  /** Reserve a turn for a caller that owns its wait and release. */
  reserveTurn() {
    const predecessor = this.#tail;
    let releaseTurn!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    return { predecessor, releaseTurn } as const;
  }
}
