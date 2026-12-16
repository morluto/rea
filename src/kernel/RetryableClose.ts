export class RetryableClose {
  #attempt: Promise<void> | undefined;

  run(close: () => Promise<void>): Promise<void> {
    return (this.#attempt ??= close().catch((cause: unknown) => {
      this.#attempt = undefined;
      throw cause;
    }));
  }
}
