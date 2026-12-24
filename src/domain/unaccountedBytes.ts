export interface UnaccountedBytes {
  readonly bytes: number;
  readonly ranges: number;
  readonly firstOffset: number | null;
}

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
    const bounded = Math.min(limit, end);
    if (bounded <= reach) return;
    bytes += bounded - reach;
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
