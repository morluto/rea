import { BinaryReader } from "./binaryContainer.js";
import type {
  AnvilChunkMetadata,
  AnvilCompression,
  AnvilRegionMetadata,
} from "./formatMetadata/anvilRegionMetadata.js";
import { malformedInput, truncatedInput } from "./parseFailure.js";
import { unaccountedBytes } from "./unaccountedBytes.js";

export const ANVIL_REGION_FORMAT = "anvil-region";
export const ANVIL_SECTOR_BYTES = 4096;
export const ANVIL_HEADER_BYTES = 2 * ANVIL_SECTOR_BYTES;
export const ANVIL_CHUNK_HEADER_BYTES = 5;
export const ANVIL_RECOGNITION_BYTES =
  ANVIL_HEADER_BYTES + ANVIL_CHUNK_HEADER_BYTES;

const REGION_WIDTH = 32;
const TABLE_ENTRIES = REGION_WIDTH * REGION_WIDTH;
const HEADER_SECTORS = ANVIL_HEADER_BYTES / ANVIL_SECTOR_BYTES;
const LENGTH_FIELD_BYTES = 4;
const EXTERNAL_FLAG = 0x80;
const EARLIEST_TIMESTAMP = Date.UTC(2010, 0, 1) / 1000;

const COMPRESSIONS: ReadonlyMap<
  number,
  { readonly name: AnvilCompression; readonly suffix: string }
> = new Map([
  [1, { name: "gzip", suffix: "gz" }],
  [2, { name: "zlib", suffix: "zlib" }],
  [3, { name: "none", suffix: "nbt" }],
  [4, { name: "lz4", suffix: "lz4" }],
  [127, { name: "custom", suffix: "bin" }],
]);
const UNKNOWN_COMPRESSION = { name: "unknown", suffix: "bin" } as const;

export interface AnvilLocation {
  readonly x: number;
  readonly z: number;
  readonly sectorOffset: number;
  readonly sectorCount: number;
  readonly timestamp: number;
}

type LocationTable =
  | { readonly ok: true; readonly locations: readonly AnvilLocation[] }
  | { readonly ok: false; readonly offset: number; readonly detail: string };

const regionReader = (bytes: Buffer): BinaryReader =>
  new BinaryReader(bytes, false, ANVIL_REGION_FORMAT);

const readLocationTable = (header: Buffer): LocationTable => {
  const reader = regionReader(header);
  const locations: AnvilLocation[] = [];
  for (let index = 0; index < TABLE_ENTRIES; index++) {
    const offset = index * 4;
    const word = reader.u32(offset);
    if (word === 0) continue;
    const location = {
      x: index % REGION_WIDTH,
      z: Math.floor(index / REGION_WIDTH),
      sectorOffset: word >>> 8,
      sectorCount: word & 0xff,
      timestamp: reader.u32(ANVIL_SECTOR_BYTES + offset),
    };
    if (location.sectorOffset < HEADER_SECTORS || location.sectorCount === 0)
      return {
        ok: false,
        offset,
        detail: `chunk ${chunkName(location)} declares ${String(location.sectorCount)} sector(s) at sector ${String(location.sectorOffset)}`,
      };
    locations.push(location);
  }
  const ordered = locations.toSorted(
    (left, right) => left.sectorOffset - right.sectorOffset,
  );
  for (const [index, current] of ordered.entries()) {
    const next = ordered[index + 1];
    if (
      next !== undefined &&
      current.sectorOffset + current.sectorCount > next.sectorOffset
    )
      return {
        ok: false,
        offset: (next.z * REGION_WIDTH + next.x) * 4,
        detail: `chunks ${chunkName(current)} and ${chunkName(next)} declare overlapping sectors`,
      };
  }
  return { ok: true, locations };
};

const chunkName = ({ x, z }: { readonly x: number; readonly z: number }) =>
  `(${String(x)}, ${String(z)})`;

const startsWithChunk = (
  prefix: Buffer,
  locations: readonly AnvilLocation[],
): boolean => {
  const first = locations.find(
    ({ sectorOffset }) => sectorOffset === HEADER_SECTORS,
  );
  if (first === undefined) return false;
  const reader = regionReader(prefix);
  const length = reader.u32(ANVIL_HEADER_BYTES);
  const type = reader.u8(ANVIL_HEADER_BYTES + LENGTH_FIELD_BYTES);
  if (length === 0 || !COMPRESSIONS.has(type & ~EXTERNAL_FLAG)) return false;
  if ((type & EXTERNAL_FLAG) !== 0) return length === 1;
  const used = Math.ceil((LENGTH_FIELD_BYTES + length) / ANVIL_SECTOR_BYTES);
  return used === first.sectorCount || used + 1 === first.sectorCount;
};

export const hasAnvilRegionHeader = (
  prefix: Buffer,
  fileSize: number,
): boolean => {
  if (
    fileSize < ANVIL_RECOGNITION_BYTES ||
    prefix.length < ANVIL_RECOGNITION_BYTES
  )
    return false;
  const table = readLocationTable(prefix);
  if (!table.ok || table.locations.length === 0) return false;
  const { locations } = table;
  const sectors = Math.ceil(fileSize / ANVIL_SECTOR_BYTES);
  const contained = locations.every(
    ({ sectorOffset, sectorCount }) => sectorOffset + sectorCount <= sectors,
  );
  const chunkFirst = startsWithChunk(prefix, locations);
  const timestamped = locations.every(
    ({ timestamp }) => timestamp >= EARLIEST_TIMESTAMP,
  );
  return contained ? chunkFirst || timestamped : chunkFirst && timestamped;
};

export type AnvilPaddingState = "zero" | "nonzero" | "unchecked";

export interface AnvilPaddingRange {
  readonly offset: number;
  readonly length: number;
}

export interface AnvilRegionSource {
  readonly read: (offset: number, length: number) => Promise<Buffer>;
  readonly scanPadding: (
    ranges: readonly AnvilPaddingRange[],
  ) => Promise<readonly AnvilPaddingState[]>;
}

export interface AnvilChunkRegion {
  readonly path: string;
  readonly offset: number;
  readonly length: number;
  readonly metadata: AnvilChunkMetadata;
}

export interface AnvilRegionLayout {
  readonly regions: readonly AnvilChunkRegion[];
  readonly complete: boolean;
  readonly limitations: readonly string[];
  readonly metadata: AnvilRegionMetadata;
}

type ChunkIssue =
  | "past-end"
  | "sector-past-end"
  | "no-length"
  | "oversized"
  | "external"
  | "external-payload"
  | "unknown-compression"
  | "slack"
  | "unchecked-slack";

const ISSUE_TEXT: Readonly<Record<ChunkIssue, string>> = {
  "past-end": "extend past the end of the file and are not listed",
  "sector-past-end":
    "declare sectors extending past the end of the file, so only their available bytes are listed",
  "no-length": "declare a zero length and are not listed",
  oversized:
    "declare more bytes than their allocated sectors hold and are not listed",
  external:
    "are stored in separate .mcc files, which this file does not contain, and are not listed",
  "external-payload":
    "are flagged as stored in separate .mcc files but also declare bytes in this file, which are not listed",
  "unknown-compression":
    "use an unrecognized compression type; bytes stored in this file are listed as is",
  slack:
    "have nonzero bytes after their payload inside their own sectors, which no member covers",
  "unchecked-slack":
    "have bytes after their payload that were not checked, because the artifact_limits.expanded_bytes allowance ran out",
};

type ChunkReport = (issue: ChunkIssue, location: AnvilLocation) => void;
type ExternalChunk = AnvilRegionMetadata["external_chunks"][number];

const readChunk = async (
  location: AnvilLocation,
  fileSize: number,
  source: AnvilRegionSource,
  report: ChunkReport,
): Promise<{
  readonly region?: AnvilChunkRegion;
  readonly external?: ExternalChunk;
  readonly padding?: AnvilPaddingRange;
}> => {
  const { x, z } = location;
  const start = location.sectorOffset * ANVIL_SECTOR_BYTES;
  const allocated = location.sectorCount * ANVIL_SECTOR_BYTES;
  const refuse = (issue: ChunkIssue) => {
    report(issue, location);
    return {};
  };
  if (start + ANVIL_CHUNK_HEADER_BYTES > fileSize) return refuse("past-end");
  const header = regionReader(
    await source.read(start, ANVIL_CHUNK_HEADER_BYTES),
  );
  const length = header.u32(0);
  const type = header.u8(LENGTH_FIELD_BYTES);
  const end = start + LENGTH_FIELD_BYTES + length;
  if (length === 0) return refuse("no-length");
  if (end > start + allocated) return refuse("oversized");
  if (end > fileSize) return refuse("past-end");
  if (start + allocated > fileSize) report("sector-past-end", location);

  const compressionType = type & ~EXTERNAL_FLAG;
  const { name, suffix } =
    COMPRESSIONS.get(compressionType) ?? UNKNOWN_COMPRESSION;
  const compression = { compression_type: compressionType, compression: name };
  if (name === "unknown") report("unknown-compression", location);
  const slack = Math.min(start + allocated, fileSize) - end;
  const padding = slack > 0 ? { padding: { offset: end, length: slack } } : {};
  if ((type & EXTERNAL_FLAG) !== 0) {
    report(length === 1 ? "external" : "external-payload", location);
    return { ...padding, external: { x, z, ...compression } };
  }
  return {
    ...padding,
    region: {
      path: `chunks/${String(x)}.${String(z)}.${suffix}`,
      offset: start + ANVIL_CHUNK_HEADER_BYTES,
      length: length - 1,
      metadata: {
        kind: "anvil-chunk",
        x,
        z,
        sector_offset: location.sectorOffset,
        sector_count: location.sectorCount,
        timestamp: location.timestamp,
        ...compression,
      },
    },
  };
};

export const parseAnvilRegion = async (
  fileSize: number,
  source: AnvilRegionSource,
): Promise<AnvilRegionLayout> => {
  if (fileSize < ANVIL_HEADER_BYTES)
    throw truncatedInput(
      ANVIL_REGION_FORMAT,
      `Anvil region header needs ${String(ANVIL_HEADER_BYTES)} bytes, found ${String(fileSize)}`,
      {
        offset: 0,
        field: "header",
        extent: { availableBytes: fileSize, requiredBytes: ANVIL_HEADER_BYTES },
      },
    );
  const table = readLocationTable(await source.read(0, ANVIL_HEADER_BYTES));
  if (!table.ok)
    throw malformedInput(
      ANVIL_REGION_FORMAT,
      `Anvil region location table is invalid: ${table.detail}`,
      { offset: table.offset, field: "location" },
    );

  const issues = new Map<ChunkIssue, AnvilLocation[]>();
  const report: ChunkReport = (issue, location) => {
    const affected = issues.get(issue);
    if (affected === undefined) issues.set(issue, [location]);
    else affected.push(location);
  };
  const regions: AnvilChunkRegion[] = [];
  const externalChunks: ExternalChunk[] = [];
  const padded: { location: AnvilLocation; range: AnvilPaddingRange }[] = [];
  for (const location of table.locations) {
    const chunk = await readChunk(location, fileSize, source, report);
    if (chunk.region !== undefined) regions.push(chunk.region);
    if (chunk.external !== undefined) externalChunks.push(chunk.external);
    if (chunk.padding !== undefined)
      padded.push({ location, range: chunk.padding });
  }
  const states = await source.scanPadding(padded.map(({ range }) => range));
  for (const [index, { location }] of padded.entries()) {
    if (states[index] === "nonzero") report("slack", location);
    else if (states[index] !== "zero") report("unchecked-slack", location);
  }

  const limitations = [...issues].map(
    ([issue, affected]) =>
      `${String(affected.length)} Anvil chunk(s) ${ISSUE_TEXT[issue]}; the first is chunk ${chunkName(affected[0]!)}.`,
  );
  const free = unaccountedBytes(
    ANVIL_HEADER_BYTES,
    fileSize,
    table.locations.map(({ sectorOffset, sectorCount }) => ({
      offset: sectorOffset * ANVIL_SECTOR_BYTES,
      size: sectorCount * ANVIL_SECTOR_BYTES,
    })),
  );
  if (free.firstOffset !== null)
    limitations.push(
      `${String(free.bytes)} byte(s) in ${String(free.ranges)} range(s) starting at offset ${String(free.firstOffset)} belong to no located chunk; free sectors can keep data from chunks that were moved or deleted.`,
    );

  return {
    regions,
    complete: limitations.length === 0,
    limitations,
    metadata: {
      kind: "anvil-region",
      file_size: fileSize,
      sector_count: Math.ceil(fileSize / ANVIL_SECTOR_BYTES),
      free_sector_count: Math.ceil(free.bytes / ANVIL_SECTOR_BYTES),
      located_chunk_count: table.locations.length,
      listed_chunk_count: regions.length,
      external_chunks: externalChunks,
    },
  };
};
