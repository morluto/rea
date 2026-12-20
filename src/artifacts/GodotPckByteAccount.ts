import { godotPckHeaderEnd } from "../domain/godotPckFormat.js";
import type { GodotPckMetadata } from "../domain/formatMetadata/packageAndGameMetadata.js";

const PADDING_READ_WINDOW_BYTES = 64 * 1024;

type PckExtent = {
  readonly byteOffset: number;
  readonly declaredSize: number;
};

export const godotPckByteAccountLimitations = async (
  header: GodotPckMetadata,
  directoryEnd: number,
  entries: readonly (PckExtent & { readonly encrypted: boolean })[],
  readRange: (offset: number, length: number) => Promise<Uint8Array>,
): Promise<string[]> => {
  if (entries.some((entry) => entry.encrypted))
    return [
      "Godot PCK byte coverage is unknown because encrypted member records do not declare their stored sizes.",
    ];
  const seen = new Map<number, number | Set<number>>();
  const regions: PckExtent[] = [
    {
      byteOffset: header.directory_start,
      declaredSize: directoryEnd - header.directory_start,
    },
  ];
  for (const entry of entries) {
    const { byteOffset, declaredSize } = entry;
    if (declaredSize <= 0) continue;
    const sizes = seen.get(byteOffset);
    if (sizes === undefined) seen.set(byteOffset, declaredSize);
    else if (typeof sizes === "number") {
      if (sizes === declaredSize) continue;
      seen.set(byteOffset, new Set([sizes, declaredSize]));
    } else {
      if (sizes.has(declaredSize)) continue;
      sizes.add(declaredSize);
    }
    regions.push(entry);
  }
  regions.sort((left, right) => left.byteOffset - right.byteOffset);
  let unaccountedBytes = 0;
  let unaccountedRanges = 0;
  let firstUnaccountedOffset: number | undefined;
  let overlappingExtents = 0;
  let scanCursor = godotPckHeaderEnd(header.pack_start, header.format_version);
  let readCount = 0;
  let windowOffset = 0;
  let windowBytes: Uint8Array = new Uint8Array(0);
  const isZeroRange = async (
    offset: number,
    length: number,
  ): Promise<boolean> => {
    const end = offset + length;
    if (offset < windowOffset || end > windowOffset + windowBytes.length) {
      const fetchLength =
        readCount === 0
          ? length
          : Math.max(
              length,
              Math.min(PADDING_READ_WINDOW_BYTES, header.pack_end - offset),
            );
      readCount += 1;
      windowOffset = offset;
      windowBytes = await readRange(offset, fetchLength);
    }
    const startIndex = offset - windowOffset;
    const endIndex = startIndex + length;
    if (startIndex < 0 || endIndex > windowBytes.length) return false;
    for (let index = startIndex; index < endIndex; index += 1) {
      if (windowBytes[index] !== 0) return false;
    }
    return true;
  };
  const isAlignedPadding = async (from: number, to: number): Promise<boolean> =>
    to % 16 === 0 && to - from <= 15 && (await isZeroRange(from, to - from));
  const addGap = (from: number, to: number) => {
    unaccountedBytes += to - from;
    unaccountedRanges += 1;
    firstUnaccountedOffset ??= from;
  };
  for (const { byteOffset, declaredSize } of regions) {
    if (
      byteOffset > scanCursor &&
      !(await isAlignedPadding(scanCursor, byteOffset))
    )
      addGap(scanCursor, byteOffset);
    else if (byteOffset < scanCursor) overlappingExtents += 1;
    scanCursor = Math.max(scanCursor, byteOffset + declaredSize);
  }
  if (scanCursor < header.pack_end) {
    const length = header.pack_end - scanCursor;
    const isEmbeddedDirectoryTail =
      header.embedded &&
      header.format_version >= 3 &&
      scanCursor === directoryEnd;
    const isPadding = isEmbeddedDirectoryTail
      ? length < 8 && (await isZeroRange(scanCursor, length))
      : await isAlignedPadding(scanCursor, header.pack_end);
    if (!isPadding) addGap(scanCursor, header.pack_end);
  }
  return [
    ...(unaccountedRanges === 0
      ? []
      : [
          `The Godot PCK directory does not account for ${String(unaccountedBytes)} byte(s) in ${String(unaccountedRanges)} range(s) inside the pack, first at offset ${String(firstUnaccountedOffset)}; members it does not list may exist there.`,
        ]),
    ...(overlappingExtents === 0
      ? []
      : [
          `${String(overlappingExtents)} Godot PCK member extent(s) overlap another member extent; those claims were not used to establish complete coverage.`,
        ]),
  ];
};
