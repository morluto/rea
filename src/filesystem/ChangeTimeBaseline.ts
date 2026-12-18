import { isAborted } from "../domain/analysisErrorCore.js";
import type { Stats } from "node:fs";

import {
  applyWindowsChangeTimeSnapshot,
  resolveWindowsChangeTimeSettle,
  type WindowsChangeTimeSettleLimits,
} from "../config/windowsChangeTimeSettle.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";

export interface ChangeTimeSettleSeams {
  readonly platform?: NodeJS.Platform | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((delayMs: number) => Promise<void>) | undefined;
  readonly environment?:
    | Readonly<Record<string, string | undefined>>
    | undefined;
  readonly limits?: WindowsChangeTimeSettleLimits | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly cancellationError?: ((reason: unknown) => Error) | undefined;
}

const limitsFrom = (
  seams: ChangeTimeSettleSeams,
): WindowsChangeTimeSettleLimits => {
  if (seams.limits !== undefined) return seams.limits;
  const resolved = resolveWindowsChangeTimeSettle(
    seams.environment ?? process.env,
  );
  if (!resolved.ok) throw resolved.error;
  return applyWindowsChangeTimeSnapshot(resolved.value);
};

const throwIfAborted = (seams: ChangeTimeSettleSeams): void => {
  if (!isAborted(seams.signal)) return;
  const reason = seams.signal.reason;
  throw seams.cancellationError ? seams.cancellationError(reason) : reason;
};

const defaultSleep = (delayMs: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, delayMs));

const changeTimeMs = (stats: Stats): number =>
  typeof stats.ctimeMs === "number" ? stats.ctimeMs : Number.NaN;

const changeTimeMayStillDrift = (
  stats: Stats,
  seams: ChangeTimeSettleSeams = {},
): boolean => {
  const platform = seams.platform ?? HOST_PLATFORM.platform;
  if (platform !== "win32") return false;
  const changeTime = changeTimeMs(stats);
  if (!Number.isFinite(changeTime)) return true;
  const now = seams.now?.() ?? Date.now();
  return now - changeTime < limitsFrom(seams).driftMs;
};

export const settleChangeTimeBaseline = async (
  read: () => Promise<Stats>,
  seams: ChangeTimeSettleSeams = {},
): Promise<Stats> => {
  throwIfAborted(seams);
  if ((seams.platform ?? HOST_PLATFORM.platform) !== "win32") {
    const observed = await read();
    throwIfAborted(seams);
    return observed;
  }
  const limits = limitsFrom(seams);
  const settled = { ...seams, limits };
  const sleep = seams.sleep ?? defaultSleep;
  let observed = await read();
  for (let poll = 0; poll < limits.maxPolls; poll += 1) {
    throwIfAborted(seams);
    if (!changeTimeMayStillDrift(observed, settled)) return observed;
    // A settle window is bounded by driftMs, not by the poll budget, so a
    // cancelled scope must not keep an inventory waiting it out.
    await sleep(limits.pollMs);
    throwIfAborted(seams);
    observed = await read();
  }
  throwIfAborted(seams);
  return observed;
};
