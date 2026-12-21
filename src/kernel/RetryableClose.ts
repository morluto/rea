export class RetryableClose {
  #attempt: Promise<void> | undefined;

  run(close: () => Promise<void>): Promise<void> {
    if (this.#attempt !== undefined) return this.#attempt;
    let start!: () => void;
    const attempt = new Promise<void>((resolve, reject) => {
      start = () => {
        try {
          resolve(close());
        } catch (cause) {
          reject(cause);
        }
      };
    }).catch((cause: unknown) => {
      this.#attempt = undefined;
      throw cause;
    });
    this.#attempt = attempt;
    start();
    return attempt;
  }
}
