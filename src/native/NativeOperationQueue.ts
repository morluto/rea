/** Serialize native provider operations and let the next run follow a failure. */
export class NativeOperationQueue {
  #tail: Promise<void> = Promise.resolve();

  run<Value>(operation: () => Promise<Value>): Promise<Value> {
    const call = this.#tail.then(operation, operation);
    this.#tail = call.then(
      () => undefined,
      () => undefined,
    );
    return call;
  }
}
