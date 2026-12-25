import { logicalPathNfc } from "./artifactIdentity.js";
import type {
  RenpyArchiveEntryMetadata,
  RenpyArchiveMetadata,
} from "./formatMetadata/renpyArchiveMetadata.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "./parseFailure.js";
import { isPortablePathSegment } from "./portablePathSegment.js";
import { unaccountedBytes } from "./unaccountedBytes.js";

export const RENPY_ARCHIVE_FORMAT = "renpy-archive";
export const RENPY_HEADER_READ_BYTES = 40;
export const RENPY_PADDING = Buffer.from("Made with Ren'Py.", "latin1");

const MAGIC = /^RPA-\d\.\d /u;
const MAGIC_PREFIX = "RPA-";
const MAGIC_BYTES = 8;
const HEADERS = [
  {
    version: "2.0",
    bytes: 25,
    pattern: /^RPA-2\.0 ([0-9a-f]{16})\n/iu,
  },
  {
    version: "3.0",
    bytes: 34,
    pattern: /^RPA-3\.0 ([0-9a-f]{16}) ([0-9a-f]{8})\n/iu,
  },
] as const;

export const hasRenpyArchiveHeader = (
  prefix: Buffer,
  fileSize: number,
): boolean => {
  const text = prefix.toString("latin1", 0, MAGIC_BYTES);
  return fileSize < MAGIC_BYTES
    ? prefix.length === fileSize && text.startsWith(MAGIC_PREFIX)
    : MAGIC.test(text);
};

export interface RenpyArchiveHeader {
  readonly version: RenpyArchiveMetadata["version"];
  readonly bytes: number;
  readonly indexOffset: number;
  readonly key: number | null;
}

export const parseRenpyArchiveHeader = (
  prefix: Buffer,
  fileSize: number,
): RenpyArchiveHeader => {
  const text = prefix.toString("latin1");
  const header = HEADERS.find(({ version }) =>
    text.startsWith(`${MAGIC_PREFIX}${version} `),
  );
  if (header === undefined) {
    if (fileSize < MAGIC_BYTES) throw cutHeader(fileSize, MAGIC_BYTES);
    throw unsupportedInput(
      RENPY_ARCHIVE_FORMAT,
      `Ren'Py archive version ${JSON.stringify(text.slice(4, 7))} is unsupported; versions 2.0 and 3.0 are supported`,
      { offset: 4, field: "version" },
    );
  }
  if (fileSize < header.bytes) throw cutHeader(fileSize, header.bytes);
  const match = header.pattern.exec(text);
  if (match === null)
    throw malformedInput(
      RENPY_ARCHIVE_FORMAT,
      "Ren'Py archive header does not hold a hexadecimal index offset and key",
      { offset: MAGIC_BYTES, field: "header" },
    );
  const indexOffset = BigInt(`0x${match[1]!}`);
  if (indexOffset < BigInt(header.bytes))
    throw malformedInput(
      RENPY_ARCHIVE_FORMAT,
      "Ren'Py archive index starts inside its header",
      { offset: MAGIC_BYTES, field: "index_offset" },
    );
  if (indexOffset >= BigInt(fileSize))
    throw truncatedInput(
      RENPY_ARCHIVE_FORMAT,
      `Ren'Py archive index starts at offset ${String(indexOffset)}, at or past the end of the ${String(fileSize)}-byte file`,
      { offset: MAGIC_BYTES, field: "index_offset" },
    );
  return {
    version: header.version,
    bytes: header.bytes,
    indexOffset: Number(indexOffset),
    key: match[2] === undefined ? null : parseInt(match[2], 16),
  };
};

const cutHeader = (availableBytes: number, requiredBytes: number) =>
  truncatedInput(
    RENPY_ARCHIVE_FORMAT,
    `Ren'Py archive ends inside its ${String(requiredBytes)}-byte header`,
    { offset: 0, field: "header", extent: { availableBytes, requiredBytes } },
  );

export interface RenpyIndexSegment {
  readonly offset: bigint;
  readonly length: bigint;
  readonly hasPrefix: boolean;
}

export interface RenpyIndexFile {
  readonly name: string;
  readonly segments: readonly RenpyIndexSegment[];
}

export interface RenpyArchiveEntry {
  readonly path: string;
  readonly offset: number | null;
  readonly size: number | null;
  readonly unavailable: string | undefined;
  readonly metadata: RenpyArchiveEntryMetadata;
}

export interface RenpyArchiveLayout {
  readonly entries: readonly RenpyArchiveEntry[];
  readonly limitations: readonly string[];
  readonly metadata: RenpyArchiveMetadata;
}

interface Extent {
  readonly offset: number;
  readonly size: number;
}

export const layoutRenpyArchive = async (
  fileSize: number,
  header: RenpyArchiveHeader,
  index: {
    readonly storedBytes: number;
    readonly files: readonly RenpyIndexFile[];
  },
  isPadding: (offset: number) => Promise<boolean>,
): Promise<RenpyArchiveLayout> => {
  const used = new Set<string>();
  const paths = index.files.map(({ name }) => {
    const path = logicalPathNfc(name);
    const key = logicalPathNfc(path.toLowerCase());
    if (used.has(key) || !path.split("/").every(isPortablePathSegment))
      return undefined;
    used.add(key);
    return path;
  });
  const fallbackDirectory = unusedDirectory(used);
  const extents: Extent[] = [
    { offset: 0, size: header.bytes },
    { offset: header.indexOffset, size: index.storedBytes },
  ];
  const refused = new Map<string, number>();
  let renamed = 0;
  const entries = index.files.map((file, position): RenpyArchiveEntry => {
    const segments = file.segments.map((segment) =>
      placeSegment(segment, header.key, fileSize),
    );
    for (const { extent } of segments)
      if (extent !== undefined) extents.push(extent);
    const unavailable = segmentRefusal(segments);
    if (unavailable !== undefined)
      refused.set(unavailable, (refused.get(unavailable) ?? 0) + 1);
    const path = paths[position];
    if (path === undefined) renamed++;
    return {
      path:
        path ?? `${fallbackDirectory}/${String(position).padStart(6, "0")}.bin`,
      offset: unavailable === undefined ? segments[0]!.extent!.offset : null,
      size: segments.every(({ extent, hasPrefix }) => extent && !hasPrefix)
        ? segments.reduce((total, { extent }) => total + extent!.size, 0)
        : null,
      unavailable,
      metadata: {
        kind: "renpy-archive-entry",
        index: position,
        stored_name: file.name,
        segment_count: file.segments.length,
      },
    };
  });
  const limitations = Array.from(
    refused,
    ([reason, count]) =>
      `${String(count)} Ren'Py archive member(s) are listed without readable bytes because of this: ${reason}.`,
  );
  if (renamed > 0)
    limitations.push(
      `${String(renamed)} Ren'Py archive member(s) have a repeated or unsafe name and are listed by index.`,
    );
  for (const extent of await paddingExtents(extents, isPadding))
    extents.push(extent);
  const gaps = unaccountedBytes(0, fileSize, extents);
  if (gaps.firstOffset !== null)
    limitations.push(
      `${String(gaps.bytes)} byte(s) in ${String(gaps.ranges)} range(s) starting at offset ${String(gaps.firstOffset)} belong to no Ren'Py archive member, index or known padding.`,
    );
  return {
    entries,
    limitations,
    metadata: {
      kind: "renpy-archive",
      version: header.version,
      file_size: fileSize,
      index_offset: header.indexOffset,
      index_key: header.key,
      index_bytes: index.storedBytes,
      file_count: index.files.length,
    },
  };
};

const unusedDirectory = (used: ReadonlySet<string>): string => {
  const roots = new Set<string>();
  for (const path of used) roots.add(path.split("/", 1)[0]!);
  let name = "unnamed";
  for (let suffix = 2; roots.has(name); suffix++)
    name = `unnamed-${String(suffix)}`;
  return name;
};

interface PlacedSegment {
  readonly extent: Extent | undefined;
  readonly hasPrefix: boolean;
}

const placeSegment = (
  segment: RenpyIndexSegment,
  key: number | null,
  fileSize: number,
): PlacedSegment => {
  const mask = BigInt(key ?? 0);
  const offset = segment.offset ^ mask;
  const length = segment.length ^ mask;
  const fits =
    offset >= 0n && length >= 0n && offset + length <= BigInt(fileSize);
  return {
    extent: fits ? { offset: Number(offset), size: Number(length) } : undefined,
    hasPrefix: segment.hasPrefix,
  };
};

const segmentRefusal = (
  segments: readonly PlacedSegment[],
): string | undefined => {
  if (segments.some(({ extent }) => extent === undefined))
    return "its stored bytes extend outside the archive";
  if (segments.length !== 1)
    return "it is not stored as exactly one byte range";
  return segments[0]!.hasPrefix
    ? "the index holds some of its bytes"
    : undefined;
};

const paddingExtents = async (
  extents: readonly Extent[],
  isPadding: (offset: number) => Promise<boolean>,
): Promise<Extent[]> => {
  const ordered = extents
    .filter(({ size }) => size > 0)
    .toSorted((left, right) => left.offset - right.offset);
  const starts = new Set(extents.map(({ offset }) => offset));
  const found: Extent[] = [];
  let reach = 0;
  for (const { offset, size } of ordered) {
    let at = reach;
    while (
      offset - at >= RENPY_PADDING.length &&
      (offset - at === RENPY_PADDING.length ||
        starts.has(at + RENPY_PADDING.length)) &&
      (await isPadding(at))
    ) {
      found.push({ offset: at, size: RENPY_PADDING.length });
      at += RENPY_PADDING.length;
    }
    reach = Math.max(reach, offset + size);
  }
  return found;
};
