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
  admitArtifactExpansion(declared, budget);
};

/** Apply the expanded-bytes limit to the reader's declared total. */
export const admitArtifactExpansion = (
  declared: number | bigint,
  budget: number,
): void => {
  if (
    typeof declared === "bigint" ? declared > BigInt(budget) : declared > budget
  )
    throw artifactReaderLimitFailure(
      "artifact_limits.expanded_bytes",
      budget,
      "bytes",
      declared,
      "memory",
    );
};

/** Admit a list of positioned members without rounding their aggregate size. */
export const admitPositionalRegionBytes = (
  regions: readonly { readonly length: number }[],
  encodedBytes: number,
  expandedBytes: number | undefined,
): void => {
  const budget = expandedBytes ?? artifactExpansionBudgetBytes(encodedBytes);
  let declared = 0n;
  for (const region of regions) declared += BigInt(region.length);
  admitArtifactExpansion(declared, budget);
};
