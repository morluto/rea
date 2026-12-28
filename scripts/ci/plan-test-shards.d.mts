import type { Vitest } from "vitest/node";

export function planTestShardInputs(
  vitest: Vitest,
  tier: "fast" | "full",
  historyOutput?: string,
): Promise<string | undefined>;
