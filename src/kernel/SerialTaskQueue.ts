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

  drain(): Promise<void> {
    return this.#tail;
  }

  reserveTurn() {
    const predecessor = this.#tail;
    let releaseTurn!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    this.#tail = predecessor.then(() => released);
    return { predecessor, releaseTurn } as const;
  }
}
