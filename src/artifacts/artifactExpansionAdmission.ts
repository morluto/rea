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

export const admitArtifactExpansion = (
  declared: number | bigint | { readonly lowerBound: bigint },
  encodedBytes: number,
  expandedBytes: number | undefined,
  boundary: "memory" | "capacity" = "capacity",
): number => {
  const budget = expandedBytes ?? artifactExpansionBudgetBytes(encodedBytes);
  const bytes = typeof declared === "object" ? declared.lowerBound : declared;
  if (bytes > budget)
    throw artifactReaderLimitFailure(
      "artifact_limits.expanded_bytes",
      budget,
      "bytes",
      declared,
      boundary,
    );
  return budget;
};

export class StoredArtifactExpansion {
  #bytes = 0n;

  add(size: number | null): void {
    if (size !== null) this.#bytes += BigInt(size);
  }

  admit(
    encodedBytes: number,
    expandedBytes: number | undefined,
    listing: "complete" | "partial" = "complete",
  ) {
    const budget = admitArtifactExpansion(
      listing === "complete" ? this.#bytes : { lowerBound: this.#bytes },
      encodedBytes,
      expandedBytes,
    );
    return { declaredBytes: Number(this.#bytes), budget };
  }
}

export const admitRepeatedStoredRanges = <T>(
  ranges: Iterable<T>,
  sizeOf: (range: T) => number | null,
  encodedBytes: number,
  expandedBytes: number | undefined,
): number => {
  const expansion = new StoredArtifactExpansion();
  for (const range of ranges) expansion.add(sizeOf(range));
  return expansion.admit(encodedBytes, expandedBytes).budget;
};

export const admitPositionalRegionBytes = (
  regions: readonly { readonly length: number }[],
  encodedBytes: number,
  expandedBytes: number | undefined,
): number =>
  admitRepeatedStoredRanges(
    regions,
    (region) => region.length,
    encodedBytes,
    expandedBytes,
  );
