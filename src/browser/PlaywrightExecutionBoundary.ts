import { addAbortListener } from "node:events";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import {
  AnalysisTimeoutError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";

export const PLAYWRIGHT_NETWORK_READ_TIMEOUT_MS = 5_000;

const OPERATION = "capture_browser_scenario" as const;

// Chrome shutdown can take several seconds; expiry bounds the response, not ownership.
export const PLAYWRIGHT_CLEANUP_CONFIRMATION_TIMEOUT_MS = 30_000;

export const withPlaywrightExecutionBoundary = <Value>(
  work: () => Promise<Value>,
  timeoutMs: number | undefined,
  signal?: AbortSignal,
  timeoutError: () => AnalysisTimeoutError = () =>
    new AnalysisTimeoutError(operation, timeoutMs ?? 0),
  operation: BrowserObservationOperation = OPERATION,
): Promise<Value> => {
  if (timeoutMs !== undefined && timeoutMs <= 0)
    return Promise.reject(timeoutError());
  if (signal?.aborted === true)
    return Promise.reject(cancelledBy(operation, signal));

  return new Promise<Value>((resolve, reject) => {
    let settled = false;
    let listener: ReturnType<typeof addAbortListener> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline =
      timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
    const scheduleTimeout = (): void => {
      if (deadline === undefined) return;
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        fail(timeoutError());
        return;
      }
      timer = setTimeout(
        scheduleTimeout,
        Math.min(remaining, MAX_NODE_TIMER_DELAY_MS),
      );
      timer.unref();
    };
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      listener?.[Symbol.dispose]();
    };
    const succeed = (value: Value): void => {
      if (settled) return;
      // A promise continuation can run before an overdue timer callback.
      if (deadline !== undefined && performance.now() >= deadline) {
        fail(timeoutError());
        return;
      }
      settled = true;
      cleanup();
      resolve(value);
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAbort = (): void => {
      fail(cancelledBy(operation, carriedReason(signal?.reason)));
    };
    scheduleTimeout();
    if (settled) return;
    listener =
      signal === undefined ? undefined : addAbortListener(signal, onAbort);
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    try {
      void work().then(succeed, fail);
    } catch (cause: unknown) {
      fail(cause);
    }
  });
};
