import { MAX_NODE_TIMER_DELAY_MS } from "./analysisResourceLimits.js";

const validBudget = (name: string, milliseconds: number): number => {
  if (
    !Number.isFinite(milliseconds) ||
    milliseconds < 0 ||
    milliseconds > MAX_NODE_TIMER_DELAY_MS
  )
    throw new RangeError(
      `${name} must be a finite millisecond count from 0 to ${String(MAX_NODE_TIMER_DELAY_MS)}`,
    );
  return milliseconds;
};

export class Deadline {
  readonly #startedAt = performance.now();
  readonly #endsAt: number;
  #finalize: Deadline | undefined;

  private constructor(
    readonly workMs: number,
    readonly finalizeMs: number,
  ) {
    this.#endsAt = this.#startedAt + workMs;
  }

  static after(
    workMs: number,
    options: { readonly finalizeMs?: number } = {},
  ): Deadline {
    return new Deadline(
      validBudget("Deadline work budget", workMs),
      validBudget("Deadline finalize budget", options.finalizeMs ?? 0),
    );
  }

  remainingMs(): number {
    return Math.max(0, Math.ceil(this.#endsAt - performance.now()));
  }

  elapsedMs(): number {
    return Math.floor(performance.now() - this.#startedAt);
  }

  expired(): boolean {
    return performance.now() >= this.#endsAt;
  }

  wallClockEpochMs(now: number): number {
    return now + this.remainingMs();
  }

  beginFinalize(): Deadline {
    this.#finalize ??= new Deadline(this.finalizeMs, 0);
    return this.#finalize;
  }
}
