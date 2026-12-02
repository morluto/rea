/** One universal Mach-O slice range and the alignment lipo used to place it. */
export interface UniversalSliceSpan {
  readonly offset: number;
  readonly size: number;
  readonly alignment: number | null;
}

/** Bytes that are neither the FAT table, alignment padding, nor a slice. */
export const unclaimedUniversalBytes = (
  fileSize: number,
  slices: readonly UniversalSliceSpan[],
  tableEnd: number | undefined,
): { readonly bytes: number; readonly start: number } | undefined => {
  if (slices.length === 0) return undefined;
  const ordered = [...slices].sort((left, right) => left.offset - right.offset);
  const first = ordered[0];
  if (first === undefined) return undefined;
  // Without the FAT table extent, bytes before the first slice stay accounted.
  let cursor = tableEnd ?? first.offset + first.size;
  let bytes = 0;
  let start: number | undefined;
  const gap = (from: number, to: number): void => {
    if (to <= from) return;
    bytes += to - from;
    start ??= from;
  };
  for (const slice of tableEnd === undefined ? ordered.slice(1) : ordered) {
    const alignment = powerOfTwo(slice.alignment) ?? 1;
    const aligned = alignUp(cursor, alignment);
    if (slice.offset > aligned) gap(aligned, slice.offset);
    cursor = Math.max(cursor, slice.offset + slice.size);
  }
  if (fileSize > cursor) gap(cursor, fileSize);
  return start === undefined ? undefined : { bytes, start };
};

const powerOfTwo = (value: number | null): number | undefined =>
  value !== null && value > 0 && (value & (value - 1)) === 0
    ? value
    : undefined;

const alignUp = (value: number, alignment: number): number => {
  const remainder = value % alignment;
  return remainder === 0 ? value : value + (alignment - remainder);
};
