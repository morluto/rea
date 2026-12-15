import { addAbortListener } from "node:events";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";

/** Track active waits for provider exit or output close. */
export class ProcessEventWaiters {
  readonly #pending = new Set<() => void>();

  get size(): number {
    return this.#pending.size;
  }

  notify(): void {
    for (const wake of this.#pending) wake();
    this.#pending.clear();
  }

  async wait(
    observed: boolean,
    timeoutMs: number | undefined,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (observed) return true;
    if (signal?.aborted === true) return false;
    if (
      timeoutMs !== undefined &&
      (!Number.isFinite(timeoutMs) || timeoutMs > MAX_NODE_TIMER_DELAY_MS)
    )
      throw new RangeError("Process event wait exceeds the timer range");
    let timer: NodeJS.Timeout | undefined;
    let listener: ReturnType<typeof addAbortListener> | undefined;
    let wake: (() => void) | undefined;
    try {
      return await new Promise<boolean>((resolve) => {
        wake = () => resolve(true);
        this.#pending.add(wake);
        const interrupt = (): void => resolve(false);
        if (timeoutMs !== undefined)
          timer = setTimeout(interrupt, Math.max(0, timeoutMs));
        if (signal !== undefined)
          listener = addAbortListener(signal, interrupt);
      });
    } finally {
      if (wake !== undefined) this.#pending.delete(wake);
      if (timer !== undefined) clearTimeout(timer);
      listener?.[Symbol.dispose]();
    }
  }
}
