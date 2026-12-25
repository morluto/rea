export interface UnaccountedBytes {
  readonly bytes: number;
  readonly ranges: number;
  readonly firstOffset: number | null;
}

interface Extent {
  readonly offset: number;
  readonly size: number;
}

export function* unaccountedRanges(
  start: number,
  end: number,
  extents: readonly Extent[],
): Generator<{ readonly offset: number; readonly length: number }> {
  const ordered = extents
    .filter(
      ({ offset, size }) => size > 0 && offset < end && offset + size > start,
    )
    .sort((left, right) => left.offset - right.offset);
  let reach = start;
  for (const { offset, size } of ordered) {
    if (offset > reach) yield { offset: reach, length: offset - reach };
    reach = Math.max(reach, offset + size);
    if (reach >= end) return;
  }
  if (reach < end) yield { offset: reach, length: end - reach };
}

export const unaccountedBytes = (
  start: number,
  end: number,
  extents: readonly Extent[],
): UnaccountedBytes => {
  let bytes = 0;
  let ranges = 0;
  let firstOffset: number | null = null;
  for (const { offset, length } of unaccountedRanges(start, end, extents)) {
    bytes += length;
    ranges++;
    firstOffset ??= offset;
  }
  return { bytes, ranges, firstOffset };
};
