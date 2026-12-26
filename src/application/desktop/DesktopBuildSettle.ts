import { setTimeout as delay } from "node:timers/promises";

import {
  appFileDigests,
  type SettleTiming,
} from "../../domain/desktop/appSettle.js";

export interface SettleClock {
  now(): number;
  delay(ms: number, signal: AbortSignal): Promise<void>;
  timeout(ms: number): AbortSignal;
}

const monotonicClock: SettleClock = {
  now: () => performance.now(),
  delay: (ms, signal) => delay(ms, undefined, { signal }),
  timeout: (ms) => AbortSignal.timeout(Math.max(1, Math.floor(ms))),
};

export interface BuildSettle extends SettleTiming {
  readonly clock?: SettleClock;
}

export interface SettledRead {
  readonly parts: readonly unknown[];
  readonly settled: boolean;
  readonly readCut: boolean;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export const settledAppData = async (
  read: (signal: AbortSignal) => Promise<readonly unknown[]>,
  timing: BuildSettle,
  signal: AbortSignal,
  waiting: (message: string) => Promise<void>,
): Promise<SettledRead> => {
  const clock = timing.clock ?? monotonicClock;
  const start = clock.now();
  const elapsed = () => clock.now() - start;
  let parts = await read(signal);
  let files = appFileDigests(parts);
  let began = 0;
  let since = elapsed();
  const unsettled = () => began - since < timing.windowMs;
  while (unsettled()) {
    const next = Math.max(
      Math.min(began + timing.intervalMs, since + timing.windowMs),
      elapsed(),
    );
    if (next >= timing.boundMs)
      return { parts, settled: false, readCut: false };
    await clock.delay(Math.max(0, next - elapsed()), signal);
    const at = Math.max(next, elapsed());
    if (at >= timing.boundMs) return { parts, settled: false, readCut: false };
    const bound = clock.timeout(timing.boundMs - at);
    let latest: readonly unknown[];
    try {
      latest = await read(AbortSignal.any([signal, bound]));
    } catch (cause: unknown) {
      if (bound.aborted && !signal.aborted)
        return { parts, settled: false, readCut: true };
      throw cause;
    }
    began = at;
    parts = latest;
    const digests = appFileDigests(latest);
    if (digests !== files) {
      since = elapsed();
      files = digests;
    }
    if (unsettled())
      await waiting(
        `waiting for the app's files to hold for ${seconds(timing.windowMs)}: unchanged for ${seconds(Math.max(0, began - since))}, ${seconds(began)} of at most ${seconds(timing.boundMs)}`,
      );
  }
  return { parts, settled: true, readCut: false };
};
