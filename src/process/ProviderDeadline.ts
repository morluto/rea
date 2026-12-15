import { addAbortListener } from "node:events";
import type { Result } from "../domain/result.js";
import { Deadline } from "../domain/deadline.js";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";

/** Result of an abort-aware interval wait. */
export type AbortableWaitResult = "elapsed" | "aborted";

/** Wait for an interval while removing the supplied abort listener on settle. */
export const waitForAbortableDelay = (
  milliseconds: number,
  signal?: AbortSignal,
): Promise<AbortableWaitResult> => {
  if (signal?.aborted === true) return Promise.resolve("aborted");
  // Node converts overflow to 1 ms. NaN also prevents a polling target
  // from ever comparing as elapsed, repeatedly waking until startup expires.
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

/** The window a startup failure finalizes under. */
export interface StartupFinalization {
  /** Monotonic finalize budget, started when finalization began. */
  readonly deadline: Deadline;
  /** The caller's signal. Startup expiry does not interrupt finalization. */
  readonly signal: AbortSignal | undefined;
}

/**
 * One absolute deadline shared by every phase of a provider startup handshake,
 * with a separate finalize budget for the work a failed startup still owes.
 *
 * The deadline owns its timer and the listener attached to an optional caller
 * signal. Adapters must dispose it after startup succeeds or fails.
 */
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

  /** Composite signal aborted by either the caller or the absolute deadline. */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** First control path that interrupted startup, if any. */
  get interruption(): "cancelled" | "timeout" | undefined {
    if (this.#interruption !== undefined) return this.#interruption;
    if (!this.#budget.expired()) return undefined;
    this.#timeoutElapsedMs ??= this.#budget.elapsedMs();
    return "timeout";
  }

  /** Elapsed startup time at the first recorded observation of expiry. */
  get timeoutElapsedMs(): number | undefined {
    return this.interruption === "timeout"
      ? (this.#timeoutElapsedMs ??= this.#budget.elapsedMs())
      : undefined;
  }

  /** Milliseconds still available to the next startup phase. */
  remainingMs(): number {
    // Node timers can fire a fraction of a millisecond before the monotonic
    // deadline, so an elapsed timer must not report time left to spend. A
    // terminal timeout also cannot regain budget after later clock queries.
    if (this.#interruption === "timeout") return 0;
    return this.#budget.remainingMs();
  }

  /**
   * Wait for at most one polling interval under the shared deadline signal.
   *
   * Treat the polling target and the startup deadline as separate absolute times.
   * Clamp each timer to the remaining budget and recheck both targets on wake.
   */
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
        // The monotonic deadline expired: a full-budget wait resolves as an
        // abort so polling stops at the boundary.
        if (this.#budget.expired()) return "aborted";
        // The polling interval elapsed without expiring the deadline.
        if (performance.now() >= targetAt) return "elapsed";
        // A timer fired before the absolute target; keep waiting.
        return poll();
      });
    };
    return poll();
  }

  /** Settle readiness under this deadline while leaving failed startup primary. */
  async finishStartup<Value, Failure>(
    start: () => Promise<Result<Value, Failure>>,
    interrupt: () => Promise<Result<never, Failure>>,
  ): Promise<Result<Value, Failure>> {
    const outcome = await start();
    if (!outcome.ok) return outcome;
    return this.interruption === undefined ? outcome : interrupt();
  }

  /**
   * Begin finalizing a failed or interrupted startup. The finalize budget
   * starts now and only the caller's signal interrupts it, so work that
   * exhausted the startup budget can still drain evidence and release what it
   * owns.
   */
  finalize(): StartupFinalization {
    return {
      deadline: this.#budget.beginFinalize(),
      signal: this.#externalSignal,
    };
  }

  /** Release the deadline timer and external abort listener. */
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

  /**
   * Arm (or re-arm) the timer that expires the absolute monotonic deadline.
   *
   * Re-check the clock before classifying expiry, and retain the residual
   * budget when the timer arrives early.
   */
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
