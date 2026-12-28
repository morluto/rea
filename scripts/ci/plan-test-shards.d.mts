import type { Vitest } from "vitest/node";

export function planTestShardInputs(
  vitest: Vitest,
  tier: "fast" | "full",
): Promise<string | undefined>;
