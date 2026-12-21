import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { artifactReaderLimitFailure } from "../resources/index.js";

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
