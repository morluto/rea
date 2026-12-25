import { addAbortListener } from "node:events";
import type { Result } from "../domain/result.js";
import { Deadline } from "../domain/deadline.js";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";

export type AbortableWaitResult = "elapsed" | "aborted";

export const waitForAbortableDelay = (
  milliseconds: number,
  signal?: AbortSignal,
): Promise<AbortableWaitResult> => {
  if (signal?.aborted === true) return Promise.resolve("aborted");
  if (Number.isNaN(milliseconds) || milliseconds > MAX_NODE_TIMER_DELAY_MS)
    return Promise.reject(new RangeError("Invalid provider delay"));
  return new Promise((resolve) => {
    const settle = (result: AbortableWaitResult): void => {
      clearTimeout(timer);
      listener?.[Symbol.dispose]();
      resolve(result);
    };
    const onAbort = (): void => settle("aborted");
    const timer = setTimeout(
      () => settle("elapsed"),
      Math.max(0, milliseconds),
    );
    const listener =
      signal === undefined ? undefined : addAbortListener(signal, onAbort);
  });
};

export interface StartupFinalization {
  readonly deadline: Deadline;
  readonly signal: AbortSignal | undefined;
}

export class ProviderStartupDeadline {
  readonly #controller = new AbortController();
  readonly #budget: Deadline;
  readonly #externalSignal: AbortSignal | undefined;
  readonly #externalListener: Disposable | undefined;
  #timer: NodeJS.Timeout | undefined;
  #interruption: "cancelled" | "timeout" | undefined;
  #timeoutElapsedMs: number | undefined;

  constructor(
    readonly timeoutMs: number,
    signal?: AbortSignal,
    options: { readonly finalizeMs?: number } = {},
  ) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
      throw new RangeError("Provider startup timeout must be positive");
    this.#budget = Deadline.after(timeoutMs, options);
    this.#externalSignal = signal;
    const onExternalAbort = () => {
      if (this.#controller.signal.aborted) return;
      if (this.#budget.expired()) {
        this.#expire();
        return;
      }
      this.#interruption = "cancelled";
      this.#abort(signal?.reason);
    };
    if (signal?.aborted === true) {
      onExternalAbort();
      return;
    }
    if (signal !== undefined)
      this.#externalListener = addAbortListener(signal, onExternalAbort);
    this.#armDeadlineTimer(timeoutMs);
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get interruption(): "cancelled" | "timeout" | undefined {
    if (this.#interruption !== undefined) return this.#interruption;
    if (!this.#budget.expired()) return undefined;
    this.#timeoutElapsedMs ??= this.#budget.elapsedMs();
    return "timeout";
  }

  get timeoutElapsedMs(): number | undefined {
    return this.interruption === "timeout"
      ? (this.#timeoutElapsedMs ??= this.#budget.elapsedMs())
      : undefined;
  }

  remainingMs(): number {
    // Node timers can fire a fraction of a millisecond before the monotonic
    // deadline, so an elapsed timer must not report time left to spend. A
    // terminal timeout also cannot regain budget after later clock queries.
    if (this.#interruption === "timeout") return 0;
    return this.#budget.remainingMs();
  }

  wait(milliseconds: number): Promise<AbortableWaitResult> {
    const targetAt = performance.now() + milliseconds;
    const poll = (): Promise<AbortableWaitResult> => {
      const budget = this.remainingMs();
      const residual = Math.max(0, targetAt - performance.now());
      return waitForAbortableDelay(
        Math.min(residual, budget),
        this.signal,
      ).then((result) => {
        if (result === "aborted") return "aborted";
        if (this.#budget.expired()) return "aborted";
        if (performance.now() >= targetAt) return "elapsed";
        return poll();
      });
    };
    return poll();
  }

  async finishStartup<Value, Failure>(
    start: () => Promise<Result<Value, Failure>>,
    interrupt: () => Promise<Result<never, Failure>>,
  ): Promise<Result<Value, Failure>> {
    const outcome = await start();
    if (!outcome.ok) return outcome;
    return this.interruption === undefined ? outcome : interrupt();
  }

  finalize(): StartupFinalization {
    return {
      deadline: this.#budget.beginFinalize(),
      signal: this.#externalSignal,
    };
  }

  dispose(): void {
    this.#clearTimer();
    this.#externalListener?.[Symbol.dispose]();
  }

  #expire(): void {
    this.#interruption = "timeout";
    this.#timeoutElapsedMs ??= this.#budget.elapsedMs();
    this.#abort(
      new DOMException("Provider startup deadline elapsed", "TimeoutError"),
    );
  }

  #abort(reason: unknown): void {
    this.#clearTimer();
    this.#externalListener?.[Symbol.dispose]();
    this.#controller.abort(reason);
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #armDeadlineTimer(milliseconds: number): void {
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#controller.signal.aborted) return;
      if (this.#budget.expired()) {
        this.#expire();
        return;
      }
      this.#armDeadlineTimer(this.remainingMs());
    }, milliseconds);
  }
}
