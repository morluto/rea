import type { SourceToken } from "./source-tokens.mjs";

export function recordPredicateCounts(
  content: string,
  tokens?: readonly SourceToken[],
): {
  named: number;
  bodies: number;
  inline: number;
};
