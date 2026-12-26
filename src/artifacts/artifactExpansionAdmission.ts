import { admitArtifactExpansion } from "../resources/index.js";

export class StoredArtifactExpansion {
  #bytes = 0n;

  add(size: number | null): void {
    if (size !== null) this.#bytes += BigInt(size);
  }

  admit(
    encodedBytes: number,
    expandedBytes: number | undefined,
    requirement: "exact" | "lower-bound" = "exact",
  ) {
    const budget = admitArtifactExpansion(
      this.#bytes,
      encodedBytes,
      expandedBytes,
      "capacity",
      requirement,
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
