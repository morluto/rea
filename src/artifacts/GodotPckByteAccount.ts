import { godotPckHeaderEnd } from "../domain/godotPckFormat.js";
import type { GodotPckMetadata } from "../domain/formatMetadata/packageAndGameMetadata.js";

/**
 * Account in-pack bytes the directory does not claim: the header, the
 * directory and the member extents tile the pack; any other byte belongs to
 * no listed member, and members the directory does not list may exist there.
 * The exporter aligns region boundaries to 16 bytes, so a padding gap of at
 * most 15 bytes ending on such a boundary stays structural; anything else is
 * unaccounted, matching the ZIP reader's byte account.
 */
export const godotPckByteAccountLimitations = (
  header: GodotPckMetadata,
  directoryEnd: number,
  entries: readonly {
    readonly byteOffset: number;
    readonly declaredSize: number;
  }[],
): string[] => {
  // Members may alias one physical range; identical extents are one claim.
  const memberExtents = new Map<string, { start: number; end: number }>();
  for (const entry of entries) {
    if (entry.declaredSize <= 0) continue;
    const start = entry.byteOffset;
    const end = start + entry.declaredSize;
    memberExtents.set(`${String(start)}:${String(end)}`, { start, end });
  }
  const regions = [
    { start: header.directory_start, end: directoryEnd },
    ...memberExtents.values(),
  ].sort((left, right) => left.start - right.start);
  let unaccountedBytes = 0;
  let unaccountedRanges = 0;
  let firstUnaccountedOffset: number | undefined;
  let overlappingExtents = 0;
  let scanCursor = godotPckHeaderEnd(header.pack_start, header.format_version);
  const addGap = (from: number, to: number) => {
    const alignment = to % 16 === 0 && to - from <= 15;
    if (alignment) return;
    unaccountedBytes += to - from;
    unaccountedRanges += 1;
    firstUnaccountedOffset ??= from;
  };
  for (const region of regions) {
    if (region.start > scanCursor) addGap(scanCursor, region.start);
    else if (region.start < scanCursor) overlappingExtents += 1;
    scanCursor = Math.max(scanCursor, region.end);
  }
  if (scanCursor < header.pack_end) addGap(scanCursor, header.pack_end);
  return [
    ...(unaccountedRanges === 0
      ? []
      : [
          `The Godot PCK directory does not account for ${String(unaccountedBytes)} byte(s) in ${String(unaccountedRanges)} range(s) after it, first at offset ${String(firstUnaccountedOffset)}; members it does not list may exist there.`,
        ]),
    ...(overlappingExtents === 0
      ? []
      : [
          `${String(overlappingExtents)} Godot PCK member extent(s) overlap another member extent; those claims were not used to establish complete coverage.`,
        ]),
  ];
};
