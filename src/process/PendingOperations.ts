import { addAbortListener } from "node:events";
import { ProcessAdmissionError } from "./ProcessAdmissionError.js";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";

export const validatePendingOperationTimeout = (
  timeoutMs: number | undefined,
): void => {
  if (
    timeoutMs !== undefined &&
    (!Number.isFinite(timeoutMs) ||
      timeoutMs < 0 ||
      timeoutMs > MAX_NODE_TIMER_DELAY_MS)
  )
    throw new RangeError("Invalid pending operation timeout");
};

export type PendingOperationOptions<Value> = {
  readonly signal?: AbortSignal;
  readonly cancelledValue: () => Value;
} & (
  | { readonly timeoutMs: number; readonly timeoutValue: () => Value }
  | { readonly timeoutMs?: never; readonly timeoutValue?: never }
);

interface PendingOperation<Value> {
  readonly reject: (cause: unknown) => void;
  readonly resolve: (value: Value) => void;
  readonly timer: NodeJS.Timeout | undefined;
  readonly listener: Disposable | undefined;
}

export class PendingOperations<Key, Value> {
  readonly #pending = new Map<Key, PendingOperation<Value>>();

  get size(): number {
    return this.#pending.size;
  }

  has(key: Key): boolean {
    return this.#pending.has(key);
  }

  wait(key: Key, options: PendingOperationOptions<Value>): Promise<Value> {
    if (this.#pending.has(key))
      throw new ProcessAdmissionError("duplicate_key");
    if (options.signal?.aborted === true)
      return new Promise((resolve) => resolve(options.cancelledValue()));

    validatePendingOperationTimeout(options.timeoutMs);

    return new Promise((resolve, reject) => {
      const timer =
        options.timeoutMs === undefined
          ? undefined
          : setTimeout(
              () => this.#finish(key, options.timeoutValue),
              options.timeoutMs,
            );
      this.#pending.set(key, {
        resolve,
        reject,
        timer,
        listener:
          options.signal === undefined
            ? undefined
            : addAbortListener(options.signal, () => {
                this.#finish(key, options.cancelledValue);
              }),
      });
    });
  }

  settle(key: Key, value: Value): boolean {
    return this.#finish(key, () => value);
  }

  failAll(valueFor: (key: Key) => Value): void {
    const batch = Array.from(this.#pending);
    for (const [key, entry] of batch)
      if (this.#pending.get(key) === entry)
        this.#finish(key, () => valueFor(key));
  }

  #finish(key: Key, project: () => Value): boolean {
    const pending = this.#pending.get(key);
    if (pending === undefined) return false;
    this.#pending.delete(key);
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    pending.listener?.[Symbol.dispose]();
    try {
      pending.resolve(project());
    } catch (cause) {
      pending.reject(cause);
    }
    return true;
  }
}
