/** Bounded windowed reads for Nuitka carrier admission:
 * safe-integer offset/length validation, `metadata_read_bytes` aggregation,
 * and explicit window sizes so no `.rsrc` or section is ever slurped whole.
 */

/** Windowed, budget-accounted view over one admitted byte source. */
export class NuitkaRangeReader {
  #readBytes = 0;
  #lastReadStoppedByBudget = false;

  constructor(
    private readonly source: Buffer,
    private readonly budgetBytes: number,
  ) {}

  /** Structure bytes actually read so far (`metadata_read_bytes`). */
  get readBytes(): number {
    return this.#readBytes;
  }

  get budgetRemaining(): number {
    return this.budgetBytes - this.#readBytes;
  }

  /** Whether the most recent `read` was refused by the budget: the window
   * fits the source and only the remaining budget is too small. A window
   * outside the source is a malformed declaration, never a budget stop. */
  get lastReadStoppedByBudget(): boolean {
    return this.#lastReadStoppedByBudget;
  }

  /** Counts bytes inspected through an already-owned parse (PE headers). */
  account(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) return;
    this.#readBytes += Math.max(0, Math.min(bytes, this.budgetRemaining));
  }

  /** The requested window, or `undefined` when it leaves the source or budget. */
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
