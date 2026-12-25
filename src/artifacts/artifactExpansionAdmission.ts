import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import type { Budget } from "../domain/budget.js";
import {
  artifactReaderLimitFailure,
  type ArtifactReaderFailure,
} from "../resources/index.js";

export const chargeStreamedExpansion = (
  budget: Budget,
  bytes: number,
): ArtifactReaderFailure | undefined => {
  if (budget.tryCharge(bytes)) return undefined;
  return artifactReaderLimitFailure(
    "artifact_limits.expanded_bytes",
    budget.maximum,
    "bytes",
    { lowerBound: BigInt(budget.used) + BigInt(bytes) },
    "memory",
  );
};

export class StoredArtifactExpansion {
  #bytes = 0n;

  add(size: number | null): void {
    if (size !== null) this.#bytes += BigInt(size);
  }

  admit(
    encodedBytes: number,
    expandedBytes: number | undefined,
    boundary: "memory" | "capacity" = "memory",
  ): number {
    const budget = expandedBytes ?? artifactExpansionBudgetBytes(encodedBytes);
    admitArtifactExpansion(this.#bytes, budget, boundary);
    return Number(this.#bytes);
  }
}

export const admitRepeatedStoredRanges = <T>(
  ranges: Iterable<T>,
  sizeOf: (range: T) => number | null,
  encodedBytes: number,
  expandedBytes: number | undefined,
): void => {
  const expansion = new StoredArtifactExpansion();
  for (const range of ranges) expansion.add(sizeOf(range));
  expansion.admit(encodedBytes, expandedBytes);
};

export const admitArtifactExpansion = (
  declared: number | bigint,
  budget: number,
  boundary: "memory" | "capacity" = "memory",
): void => {
  if (declared > budget)
    throw artifactReaderLimitFailure(
      "artifact_limits.expanded_bytes",
      budget,
      "bytes",
      declared,
      boundary,
    );
};

export const admitPositionalRegionBytes = (
  regions: readonly { readonly length: number }[],
  encodedBytes: number,
  expandedBytes: number | undefined,
): void => {
  admitRepeatedStoredRanges(
    regions,
    (region) => region.length,
    encodedBytes,
    expandedBytes,
  );
};
