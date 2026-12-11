/** File bytes that no parsed structure or member extent accounts for. */
export interface UnaccountedBytes {
  readonly bytes: number;
  readonly ranges: number;
  /** Start of the first unaccounted range; null when every byte is accounted. */
  readonly firstOffset: number | null;
}

/**
 * Bytes in `[start, end)` that no extent covers. Extents may overlap, so their
 * union is measured. Gaps before, between and after extents are all
 * unaccounted; empty extents cover nothing.
 */
export const unaccountedBytes = (
  start: number,
  end: number,
  extents: readonly { readonly offset: number; readonly size: number }[],
): UnaccountedBytes => {
  const ordered = extents
    .filter((extent) => extent.size > 0)
    .map((extent) => [extent.offset, extent.offset + extent.size] as const)
    .sort((left, right) => left[0] - right[0]);
  let reach = start;
  let bytes = 0;
  let ranges = 0;
  let firstOffset: number | null = null;
  const gapUntil = (limit: number): void => {
    if (limit <= reach) return;
    bytes += limit - reach;
    ranges += 1;
    firstOffset ??= reach;
  };
  for (const [offset, extentEnd] of ordered) {
    gapUntil(offset);
    reach = Math.max(reach, extentEnd);
  }
  gapUntil(end);
  return { bytes, ranges, firstOffset };
};
