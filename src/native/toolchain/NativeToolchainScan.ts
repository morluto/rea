import {
  imageSectionHoldsInstructions,
  type BinaryContainer,
} from "../../domain/binaryContainer.js";
import type { ByteSource } from "../../domain/byteSource.js";
import {
  MAX_TOOLCHAIN_MARKER_LOCATIONS,
  MAX_TOOLCHAIN_MARKER_TEXT,
  MAX_TOOLCHAIN_STRING_BYTES,
  MIN_TOOLCHAIN_STRING_BYTES,
  matchToolchainMarkers,
  NATIVE_TOOLCHAIN_SCAN_BYTES,
  NATIVE_TOOLCHAIN_VERSION_BYTES,
  toolchainVersionBytes,
  TOOLCHAIN_MARKERS,
  type NativeToolchainMarker,
  type NativeToolchainReport,
} from "../../domain/native/nativeToolchain.js";

/** Recovery for a control that stopped the search, by whether it can still be raised. */
export const toolchainScanRetry = (
  parameter: string,
  effective: number,
  maximum: number,
) =>
  effective < maximum
    ? `Retry with a larger ${parameter} (at most ${String(maximum)}) to search further.`
    : `${parameter} is already at its maximum, ${String(maximum)}, and no narrower selection searches the remaining bytes, so this release cannot finish the search; the markers listed cover the examined bytes.`;

/** Bytes read per step; the scan yields between steps. */
const SCAN_CHUNK_BYTES = 1024 * 1024;

export interface ToolchainScanResult {
  readonly markers: NativeToolchainMarker[];
  readonly coverage: NativeToolchainReport["coverage"];
}

interface NamedRange {
  readonly start: number;
  readonly end: number;
  readonly name: string;
}

/** Printable ASCII and horizontal tab form one string run. */
const printable = (byte: number): boolean =>
  (byte >= 0x20 && byte <= 0x7e) || byte === 0x09;

const sectionRanges = (container: BinaryContainer): NamedRange[] =>
  container.sections.flatMap((section) =>
    section.file_backed && section.size > 0 && section.name !== null
      ? [
          {
            start: section.offset,
            end: section.offset + section.size,
            name: section.name,
          },
        ]
      : [],
  );

const segmentRanges = (container: BinaryContainer): NamedRange[] =>
  container.format === "macho"
    ? container.macho_segments.flatMap((segment) =>
        segment.file_size > 0n &&
        segment.file_offset + segment.file_size <=
          BigInt(Number.MAX_SAFE_INTEGER)
          ? [
              {
                start: Number(segment.file_offset),
                end: Number(segment.file_offset + segment.file_size),
                name: segment.name,
              },
            ]
          : [],
      )
    : [];

const containing = (
  ranges: readonly NamedRange[],
  offset: number,
): string | null =>
  ranges.find((range) => offset >= range.start && offset < range.end)?.name ??
  null;

interface ByteRange {
  readonly start: number;
  readonly end: number;
}

/** Sorted, merged ranges clipped to `[0, size)`. */
const merge = (ranges: readonly ByteRange[], size: number): ByteRange[] => {
  const sorted = ranges
    .map((range) => ({
      start: Math.max(0, range.start),
      end: Math.min(size, range.end),
    }))
    .filter((range) => range.end > range.start)
    .sort((left, right) => left.start - right.start);
  const merged: { start: number; end: number }[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && range.start <= last.end)
      last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
};

/** Overlap of two sorted, merged range lists, in one linear pass. */
const intersect = (
  left: readonly ByteRange[],
  right: readonly ByteRange[],
): ByteRange[] => {
  const overlap: ByteRange[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const a = left[i]!;
    const b = right[j]!;
    const start = Math.max(a.start, b.start);
    const end = Math.min(a.end, b.end);
    if (end > start) overlap.push({ start, end });
    if (a.end < b.end) i += 1;
    else j += 1;
  }
  return overlap;
};

/** `[0, size)` minus merged `covered` ranges. */
const complement = (
  covered: readonly ByteRange[],
  size: number,
): ByteRange[] => {
  const gaps: ByteRange[] = [];
  let cursor = 0;
  for (const range of covered) {
    if (range.start > cursor) gaps.push({ start: cursor, end: range.start });
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < size) gaps.push({ start: cursor, end: size });
  return gaps;
};

/**
 * Every image byte once, ordered so that a bounded scan reaches strings
 * first: sections without instructions, then bytes outside every section
 * (headers, Mach-O __LINKEDIT symbol strings, unsectioned data), then
 * instruction sections.
 */
export const toolchainScanOrder = (
  container: BinaryContainer,
  size: number,
): ByteRange[] => {
  const backed = container.sections.filter(
    (section) => section.file_backed && section.size > 0,
  );
  const range = (section: (typeof backed)[number]): ByteRange => ({
    start: section.offset,
    end: section.offset + section.size,
  });
  const data = merge(
    backed
      .filter((section) => !imageSectionHoldsInstructions(section))
      .map(range),
    size,
  );
  const all = merge(backed.map(range), size);
  const code = intersect(all, complement(data, size));
  return [...data, ...complement(all, size), ...code];
};

/**
 * Search one selected image for listed toolchain markers in printable ASCII
 * runs, in `toolchainScanOrder`, until `scanBytes` are examined. Offsets are
 * reported in the original file by adding `fileOffset`; section and segment
 * names come from the parsed container, never from the matched text.
 */
export const scanToolchainMarkers = async (
  source: ByteSource,
  container: BinaryContainer,
  scanBytes: number,
  maxVersionBytes: number,
  fileOffset: number,
  pause: () => Promise<void>,
): Promise<ToolchainScanResult> => {
  const sections = sectionRanges(container);
  const segments = segmentRanges(container);
  const order = toolchainScanOrder(container, source.size);
  const found = new Map<
    string,
    {
      occurrences: number;
      locations: NativeToolchainMarker["locations"];
      /** Every distinct version seen, in scan order. */
      versions: Set<string>;
    }
  >();
  let stringsExamined = 0;
  let stringsTruncated = 0;
  let versionBytes = 0;
  /** Image offset of the string that would pass maxVersionBytes. */
  let stoppedAt: number | undefined;

  let runStart = -1;
  let runLength = 0;
  // Text of a run that began in an earlier chunk, capped at the matched prefix.
  let carried = "";

  const textOf = (chunk: Buffer, from: number, to: number): string => {
    const room = MAX_TOOLCHAIN_STRING_BYTES - carried.length;
    return room <= 0
      ? carried
      : carried + chunk.toString("latin1", from, Math.min(to, from + room));
  };

  const emit = (text: string, terminated = true) => {
    if (runLength >= MIN_TOOLCHAIN_STRING_BYTES) {
      const hits = matchToolchainMarkers(
        text,
        terminated && runLength <= MAX_TOOLCHAIN_STRING_BYTES,
      );
      // Account for new versions before keeping any fact from this string.
      let added = 0;
      for (const hit of hits)
        if (
          hit.version !== null &&
          found.get(hit.marker.id)?.versions.has(hit.version) !== true
        )
          added += toolchainVersionBytes(hit.version);
      if (versionBytes + added > maxVersionBytes) {
        stoppedAt = runStart;
        return;
      }
      versionBytes += added;
      stringsExamined += 1;
      if (runLength > MAX_TOOLCHAIN_STRING_BYTES) stringsTruncated += 1;
      for (const hit of hits) {
        const entry = found.get(hit.marker.id) ?? {
          occurrences: 0,
          locations: [],
          versions: new Set<string>(),
        };
        entry.occurrences += 1;
        if (entry.locations.length < MAX_TOOLCHAIN_MARKER_LOCATIONS) {
          const section = containing(sections, runStart);
          entry.locations.push({
            offset: runStart + fileOffset,
            section,
            segment: section === null ? containing(segments, runStart) : null,
            // sample-cap: matched text is an excerpt; text_truncated marks the cut and offset locates the whole string.
            text: text.slice(0, MAX_TOOLCHAIN_MARKER_TEXT),
            text_truncated:
              runLength > MAX_TOOLCHAIN_MARKER_TEXT ||
              text.length > MAX_TOOLCHAIN_MARKER_TEXT,
          });
        }
        if (hit.version !== null) entry.versions.add(hit.version);
        found.set(hit.marker.id, entry);
      }
    }
    runStart = -1;
    runLength = 0;
    carried = "";
  };

  let examined = 0;
  scan: for (const range of order) {
    const end = Math.min(range.end, range.start + (scanBytes - examined));
    if (end <= range.start) break;
    for (let base = range.start; base < end; base += SCAN_CHUNK_BYTES) {
      await pause();
      const chunk = await source.readRange(
        base,
        Math.min(SCAN_CHUNK_BYTES, end - base),
      );
      let segmentStart = 0;
      for (let index = 0; index < chunk.length; index += 1) {
        if (printable(chunk[index]!)) {
          if (runStart < 0) {
            runStart = base + index;
            segmentStart = index;
          }
          runLength += 1;
          continue;
        }
        if (runStart >= 0) {
          emit(
            runLength >= MIN_TOOLCHAIN_STRING_BYTES
              ? textOf(chunk, segmentStart, index)
              : "",
          );
          if (stoppedAt !== undefined) {
            examined += stoppedAt - range.start;
            break scan;
          }
        }
      }
      // A run still open continues into the next chunk from its first byte.
      if (runStart >= 0) carried = textOf(chunk, segmentStart, chunk.length);
    }
    // A run ends with its range; one cut by max_scan_bytes is matched on
    // the bytes examined. A run reaching the end of the image is known
    // terminated, so its exact markers still count.
    if (runStart >= 0) emit(carried, end >= source.size);
    if (stoppedAt !== undefined) {
      examined += stoppedAt - range.start;
      break;
    }
    examined += end - range.start;
  }

  const markers = TOOLCHAIN_MARKERS.flatMap(
    (marker): NativeToolchainMarker[] => {
      const entry = found.get(marker.id);
      return entry === undefined
        ? []
        : [
            {
              id: marker.id,
              language: marker.language,
              kind: marker.kind,
              strength: marker.strength,
              description: marker.description,
              occurrences: entry.occurrences,
              locations: entry.locations,
              versions: [...entry.versions],
            },
          ];
    },
  );
  for (const marker of markers)
    marker.locations.sort((left, right) => left.offset - right.offset);
  const complete = examined === source.size;
  return {
    markers,
    coverage: {
      status: complete ? "complete" : "partial",
      examined_bytes: examined,
      image_bytes: source.size,
      strings_examined: stringsExamined,
      strings_truncated: stringsTruncated,
      stopped_by: complete
        ? null
        : stoppedAt !== undefined
          ? "max_version_bytes"
          : "max_scan_bytes",
      reason: complete
        ? null
        : stoppedAt !== undefined
          ? `max_version_bytes (${String(maxVersionBytes)}) stopped the search before the string at file offset ${String(stoppedAt + fileOffset)}, after ${String(examined)} of ${String(source.size)} image bytes, because its stated versions would pass the limit; markers in the remaining bytes were not examined. A compiler states one version. ${toolchainScanRetry("max_version_bytes", maxVersionBytes, NATIVE_TOOLCHAIN_VERSION_BYTES.maximum)}`
          : `max_scan_bytes stopped the search after ${String(examined)} of ${String(source.size)} image bytes; markers in the remaining bytes were not examined. Sections without instructions are searched first, then bytes outside sections, then instruction sections. ${toolchainScanRetry("max_scan_bytes", scanBytes, NATIVE_TOOLCHAIN_SCAN_BYTES.maximum)}`,
    },
  };
};
