import type { Vitest } from "vitest/node";

export function planTestShardInputs(
  vitest: Vitest,
): Promise<string | undefined>;
