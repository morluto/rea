import { setImmediate } from "node:timers/promises";

import { assertArtifactReadActive } from "../../resources/index.js";

const YIELD_EVERY = 4096;

export const yieldDue = (processed: number): boolean =>
  processed > 0 && processed % YIELD_EVERY === 0;

export const yieldToCaller = async (
  signal: AbortSignal | undefined,
): Promise<void> => {
  await setImmediate();
  assertArtifactReadActive(signal);
};
