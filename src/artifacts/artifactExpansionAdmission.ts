import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { artifactReaderLimitFailure } from "../resources/index.js";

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
