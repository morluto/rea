import { godotPckHeaderEnd } from "../domain/godotPckFormat.js";
import type { GodotPckMetadata } from "../domain/formatMetadata/packageAndGameMetadata.js";

const PADDING_READ_WINDOW_BYTES = 4096;

type PckExtent = {
  readonly byteOffset: number;
  readonly declaredSize: number;
};

const uniqueRegions = (
  header: GodotPckMetadata,
  directoryEnd: number,
  entries: readonly PckExtent[],
): PckExtent[] => {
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
  return regions;
};

const EXPORTER_ALIGNMENT = 16;
const PCK_PACKER_DEFAULT_ALIGNMENT = 32;

const packAlignment = (
  header: GodotPckMetadata,
  entries: readonly PckExtent[],
): number => {
  const dataEnd =
    header.format_version >= 3 ? header.directory_start : header.pack_end;
  return dataEnd % PCK_PACKER_DEFAULT_ALIGNMENT === 0 &&
    entries.every(
      ({ byteOffset, declaredSize }) =>
        declaredSize <= 0 || byteOffset % PCK_PACKER_DEFAULT_ALIGNMENT === 0,
    )
    ? PCK_PACKER_DEFAULT_ALIGNMENT
    : EXPORTER_ALIGNMENT;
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
  const regions = uniqueRegions(header, directoryEnd, entries);
  const alignment = packAlignment(header, entries);
  let unaccountedBytes = 0;
  let unaccountedRanges = 0;
  let firstUnaccountedOffset: number | undefined;
  let overlappingExtents = 0;
  let scanCursor = godotPckHeaderEnd(header.pack_start, header.format_version);
  const pendingPadding: { from: number; to: number }[] = [];
  const canBeAlignmentPadding = (from: number, to: number): boolean =>
    to % alignment === 0 && to - from < alignment;
  const addGap = (from: number, to: number) => {
    unaccountedBytes += to - from;
    unaccountedRanges += 1;
    firstUnaccountedOffset = Math.min(firstUnaccountedOffset ?? from, from);
  };
  const checkPendingPadding = async () => {
    const first = pendingPadding[0];
    const last = pendingPadding.at(-1);
    if (first === undefined || last === undefined) return;

    const bytes = await readRange(first.from, last.to - first.from);
    for (const { from, to } of pendingPadding) {
      const gap = bytes.subarray(from - first.from, to - first.from);
      if (gap.length !== to - from || gap.some((byte) => byte !== 0))
        addGap(from, to);
    }
    pendingPadding.length = 0;
  };
  const checkGap = async (
    from: number,
    to: number,
    couldBePadding: boolean,
  ) => {
    if (!couldBePadding) {
      addGap(from, to);
      return;
    }

    const first = pendingPadding[0];
    if (first !== undefined && to - first.from > PADDING_READ_WINDOW_BYTES)
      await checkPendingPadding();
    pendingPadding.push({ from, to });
  };
  for (const { byteOffset, declaredSize } of regions) {
    if (byteOffset > scanCursor)
      await checkGap(
        scanCursor,
        byteOffset,
        canBeAlignmentPadding(scanCursor, byteOffset),
      );
    else if (byteOffset < scanCursor) overlappingExtents += 1;
    scanCursor = Math.max(scanCursor, byteOffset + declaredSize);
  }
  if (scanCursor < header.pack_end) {
    const length = header.pack_end - scanCursor;
    const isEmbeddedDirectoryTail =
      header.embedded &&
      header.format_version >= 3 &&
      scanCursor === directoryEnd;
    await checkGap(
      scanCursor,
      header.pack_end,
      isEmbeddedDirectoryTail
        ? length < 8
        : canBeAlignmentPadding(scanCursor, header.pack_end),
    );
  }
  await checkPendingPadding();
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
