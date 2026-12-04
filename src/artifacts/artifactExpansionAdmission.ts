import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { artifactReaderLimitFailure } from "../resources/index.js";

/**
 * Admit stored ranges that entries may repeat before any of them is read.
 * Every occurrence is hashed and can be extracted separately, so each one is
 * charged against `artifact_limits.expanded_bytes`, even when several name
 * the same bytes. `encodedBytes` sizes the default budget.
 */
export const admitRepeatedStoredRanges = (
  declaredSizes: Iterable<number>,
  encodedBytes: number,
  expandedBytes: number | undefined,
): void => {
  const budget = expandedBytes ?? artifactExpansionBudgetBytes(encodedBytes);
  let declared = 0;
  for (const size of declaredSizes) declared += size;
  if (declared > budget)
    throw artifactReaderLimitFailure(
      "artifact_limits.expanded_bytes",
      budget,
      "bytes",
      declared,
      "memory",
    );
};
