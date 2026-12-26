import { MAX_NODE_TIMER_DELAY_MS } from "../../domain/analysisResourceLimits.js";
export interface ProcessTimer {
  cancel(): void;
}

export type ProcessTimerScheduler = (
  callback: () => void,
  delayMs: number,
) => ProcessTimer;

const systemTimerScheduler: ProcessTimerScheduler = (callback, delayMs) => {
  const timer = setTimeout(callback, delayMs);
  return { cancel: () => clearTimeout(timer) };
};

export const scheduleProcessDelay = (
  delayMs: number,
  callback: () => void,
  schedule: ProcessTimerScheduler = systemTimerScheduler,
): ProcessTimer => {
  if (!Number.isSafeInteger(delayMs) || delayMs < 0)
    throw new RangeError("Process delay must be a nonnegative safe integer");
  let remaining = delayMs;
  let timer: ProcessTimer | undefined;
  let cancelled = false;

  const scheduleNext = (): void => {
    if (cancelled) return;
    const interval = Math.min(remaining, MAX_NODE_TIMER_DELAY_MS);
    timer = schedule(() => {
      if (cancelled) return;
      remaining -= interval;
      if (remaining === 0) callback();
      else scheduleNext();
    }, interval);
  };

  scheduleNext();
  return {
    cancel: () => {
      cancelled = true;
      timer?.cancel();
    },
  };
};

export const scheduleProcessInterval = (
  callback: () => void,
  intervalMs: number,
): ProcessTimer => {
  const timer = setInterval(callback, intervalMs);
  return { cancel: () => clearInterval(timer) };
};
