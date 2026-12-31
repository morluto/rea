export class NuitkaRangeReader {
  #readBytes = 0;
  #lastReadStoppedByBudget = false;

  constructor(
    private readonly source: Buffer,
    private readonly budgetBytes: number,
  ) {}

  get readBytes(): number {
    return this.#readBytes;
  }

  get budgetRemaining(): number {
    return this.budgetBytes - this.#readBytes;
  }

  get lastReadStoppedByBudget(): boolean {
    return this.#lastReadStoppedByBudget;
  }

  account(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) return;
    this.#readBytes += Math.max(0, Math.min(bytes, this.budgetRemaining));
  }

  read(offset: number, bytes: number): Buffer | undefined {
    this.#lastReadStoppedByBudget = false;
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(bytes) ||
      offset < 0 ||
      bytes <= 0 ||
      offset > this.source.length - bytes
    )
      return undefined;
    if (bytes > this.budgetRemaining) {
      this.#lastReadStoppedByBudget = true;
      return undefined;
    }
    this.#readBytes += bytes;
    return this.source.subarray(offset, offset + bytes);
  }
}
