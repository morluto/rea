import { z } from "zod";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { readUint16At, readUint32At } from "../binaryContainer.js";
import {
  countByteValues,
  entropyFromCounts,
  wholeFileByteCounts,
} from "./byteEntropy.js";

/**
 * A bounded raw inventory for a file whose format REA does not recognize:
 * identity, embedded signature candidates, a bounded decompression probe for
 * compressed-stream candidates, and coverage accounting over the examined
 * window. Candidates are magic-level observations, never identifications.
 * Every offset is an absolute file offset, never a program memory address.
 */

/** Leading bytes reported with the identity: enough for common magics. */
export const RAW_INVENTORY_LEADING_BYTES = 16;
/** File bytes one scan pass reads at a time. */
export const RAW_INVENTORY_SCAN_CHUNK_BYTES = 65_536;
/** A run of NUL bytes this long or longer counts as zero padding. */
export const MIN_ZERO_RUN_BYTES = 16;

/** Padding runs or gaps retained per call; past it, coverage reports truncation. */
export const MAX_RAW_INVENTORY_COVERAGE_RANGES = 4096;

/** Largest byte sample one gap's entropy reads; larger gaps report a sampled entropy. */
export const GAP_ENTROPY_SAMPLE_BYTES = 65_536;
/** Header bytes read at a candidate offset to confirm and size a PE image. */
export const PE_CANDIDATE_PROBE_BYTES = 4096;
/** A PE declaring more sections than this is not a PE the inventory sizes. */
export const MAX_PE_CANDIDATE_SECTIONS = 96;
/** Longest signature the scanner matches; the carry keeps one less byte. */
export const MAX_SIGNATURE_BYTES = 8;

export const RAW_INVENTORY_CANDIDATE_KINDS = [
  "zlib-stream",
  "gzip-stream",
  "zstd-frame",
  "lz4-frame",
  "pe-image",
  "dos-mz",
  "elf-image",
  "macho-image",
  "dxbc-container",
  "spirv-module",
  "png-image",
  "dds-texture",
  "ogg-stream",
] as const;
export type RawInventoryCandidateKind =
  (typeof RAW_INVENTORY_CANDIDATE_KINDS)[number];

/** One signature: the matched bytes, and a validator for the bytes that follow. */
export interface RawInventorySignature {
  readonly kind: RawInventoryCandidateKind;
  readonly magic: Uint8Array;
  /** Bytes a match must span; a validator may need bytes past the magic. */
  readonly span: number;
  readonly validate?: (following: Uint8Array) => boolean;
}

/** Bytes a zlib header's first byte can carry: deflate method 8, window 256 B to 32 KiB. */
const ZLIB_CMF_BYTES = [0x08, 0x18, 0x28, 0x38, 0x48, 0x58, 0x68, 0x78];

/** A zlib header is its CMF byte with a check byte making the 16-bit word a multiple of 31. */
const zlibCheckByte =
  (cmf: number) =>
  (following: Uint8Array): boolean =>
    following.length >= 1 && ((cmf << 8) | following[0]!) % 31 === 0;

const zlibSignatures: readonly RawInventorySignature[] = ZLIB_CMF_BYTES.map(
  (cmf) => ({
    kind: "zlib-stream" as const,
    magic: Uint8Array.of(cmf),
    span: 2,
    validate: zlibCheckByte(cmf),
  }),
);

export const RAW_INVENTORY_SIGNATURES: readonly RawInventorySignature[] = [
  ...zlibSignatures,
  { kind: "gzip-stream", magic: Uint8Array.of(0x1f, 0x8b, 0x08), span: 3 },
  { kind: "zstd-frame", magic: Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd), span: 4 },
  { kind: "lz4-frame", magic: Uint8Array.of(0x04, 0x22, 0x4d, 0x18), span: 4 },
  { kind: "pe-image", magic: Uint8Array.of(0x4d, 0x5a), span: 2 },
  { kind: "elf-image", magic: Uint8Array.of(0x7f, 0x45, 0x4c, 0x46), span: 4 },
  {
    kind: "macho-image",
    magic: Uint8Array.of(0xfe, 0xed, 0xfa, 0xce),
    span: 4,
  },
  {
    kind: "macho-image",
    magic: Uint8Array.of(0xfe, 0xed, 0xfa, 0xcf),
    span: 4,
  },
  {
    kind: "macho-image",
    magic: Uint8Array.of(0xce, 0xfa, 0xed, 0xfe),
    span: 4,
  },
  {
    kind: "macho-image",
    magic: Uint8Array.of(0xcf, 0xfa, 0xed, 0xfe),
    span: 4,
  },
  {
    kind: "macho-image",
    magic: Uint8Array.of(0xca, 0xfe, 0xba, 0xbe),
    span: 4,
  },
  {
    kind: "dxbc-container",
    magic: Uint8Array.of(0x44, 0x58, 0x42, 0x43),
    span: 4,
  },
  {
    kind: "spirv-module",
    magic: Uint8Array.of(0x03, 0x02, 0x23, 0x07),
    span: 4,
  },
  {
    kind: "spirv-module",
    magic: Uint8Array.of(0x07, 0x23, 0x02, 0x03),
    span: 4,
  },
  {
    kind: "png-image",
    magic: Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    span: 8,
  },
  {
    kind: "dds-texture",
    magic: Uint8Array.of(0x44, 0x44, 0x53, 0x20),
    span: 4,
  },
  { kind: "ogg-stream", magic: Uint8Array.of(0x4f, 0x67, 0x67, 0x53), span: 4 },
];

/** One raw signature sighting inside a scanned buffer. */
export interface RawInventorySignatureMatch {
  readonly kind: RawInventoryCandidateKind;
  readonly offset: number;
  readonly span: number;
}

/**
 * Every signature sighting in `bytes`, whose first byte sits at `baseOffset`
 * in the file. The caller supplies a buffer that starts with the carry from
 * the previous chunk and deduplicates across rounds; this helper only matches.
 */
export const findSignatureMatches = (
  bytes: Uint8Array,
  baseOffset: number,
): RawInventorySignatureMatch[] => {
  const matches: RawInventorySignatureMatch[] = [];
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const signature of RAW_INVENTORY_SIGNATURES) {
    let from = 0;
    for (;;) {
      const at = buffer.indexOf(signature.magic, from);
      if (at === -1) break;
      from = at + 1;
      if (at + signature.span > bytes.length) continue;
      if (
        signature.validate !== undefined &&
        !signature.validate(bytes.subarray(at + signature.magic.length))
      )
        continue;
      matches.push({
        kind: signature.kind,
        offset: baseOffset + at,
        span: signature.span,
      });
    }
  }
  return matches.sort((left, right) => left.offset - right.offset);
};

/**
 * The extent a PE header declares, from up to PE_CANDIDATE_PROBE_BYTES read at
 * the image's first byte. Returns null when the header is not a confirmed PE
 * or its section table runs past the probed bytes; the candidate stays, its
 * extent unknown.
 */
export const parsePeExtent = (
  header: Uint8Array,
  fileSize: number,
  baseOffset: number,
): number | null => {
  if (header.length < 0x40 || header[0] !== 0x4d || header[1] !== 0x5a)
    return null;
  const peOffset = readUint32At(header, 0x3c, true);
  if (peOffset + 24 > header.length) return null;
  if (
    header[peOffset] !== 0x50 ||
    header[peOffset + 1] !== 0x45 ||
    header[peOffset + 2] !== 0 ||
    header[peOffset + 3] !== 0
  )
    return null;
  const sections = readUint16At(header, peOffset + 6, true);
  if (sections === 0 || sections > MAX_PE_CANDIDATE_SECTIONS) return null;
  const optionalHeaderBytes = readUint16At(header, peOffset + 20, true);
  const sectionTable = peOffset + 24 + optionalHeaderBytes;
  if (sectionTable + sections * 40 > header.length) return null;
  let extent = sectionTable + sections * 40;
  // SizeOfHeaders covers the DOS stub, PE header and section table, rounded
  // up by the loader; header bytes before the first section are the image's.
  if (optionalHeaderBytes >= 64)
    extent = Math.max(extent, readUint32At(header, peOffset + 24 + 60, true));
  for (let index = 0; index < sections; index += 1) {
    const section = sectionTable + index * 40;
    const rawBytes = readUint32At(header, section + 16, true);
    const rawOffset = readUint32At(header, section + 20, true);
    if (rawBytes > 0) extent = Math.max(extent, rawOffset + rawBytes);
  }
  return Math.min(extent, fileSize - baseOffset);
};

/** Whether the probed header confirms a PE signature; an unconfirmed MZ is a dos-mz candidate. */
export const confirmsPeSignature = (header: Uint8Array): boolean => {
  if (header.length < 0x40) return false;
  const peOffset = readUint32At(header, 0x3c, true);
  return (
    peOffset + 4 <= header.length &&
    header[peOffset] === 0x50 &&
    header[peOffset + 1] === 0x45 &&
    header[peOffset + 2] === 0 &&
    header[peOffset + 3] === 0
  );
};

/** The extent a DXBC container declares in its total-size field; null when implausible. */
export const parseDxbcExtent = (
  header: Uint8Array,
  fileSize: number,
  baseOffset: number,
): number | null => {
  if (header.length < 32) return null;
  const total = readUint32At(header, 24, true);
  return total >= 32 && total <= fileSize - baseOffset ? total : null;
};

export interface ByteRange {
  readonly offset: number;
  readonly length: number;
}

/** Sort ranges and merge overlapping or touching spans. */
export const mergeByteRanges = (ranges: readonly ByteRange[]): ByteRange[] => {
  const sorted = [...ranges]
    .filter((range) => range.length > 0)
    .sort((left, right) => left.offset - right.offset);
  const merged: { offset: number; length: number }[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && range.offset <= last.offset + last.length)
      last.length = Math.max(
        last.length,
        range.offset + range.length - last.offset,
      );
    else merged.push({ ...range });
  }
  return merged;
};

/** The parts of `examined` that no covered range explains. */
export const coverageGaps = (
  examined: ByteRange,
  covered: readonly ByteRange[],
): ByteRange[] => {
  const gaps: ByteRange[] = [];
  let cursor = examined.offset;
  const end = examined.offset + examined.length;
  for (const range of mergeByteRanges(covered)) {
    const start = Math.max(range.offset, examined.offset);
    const stop = Math.min(range.offset + range.length, end);
    if (start > cursor) gaps.push({ offset: cursor, length: start - cursor });
    cursor = Math.max(cursor, stop);
  }
  if (cursor < end) gaps.push({ offset: cursor, length: end - cursor });
  return gaps;
};

/** Clip a range to an examined window, dropping empty intersections. */
export const clipRange = (
  range: ByteRange,
  examined: ByteRange,
): ByteRange | undefined => {
  const start = Math.max(range.offset, examined.offset);
  const end = Math.min(
    range.offset + range.length,
    examined.offset + examined.length,
  );
  return end > start ? { offset: start, length: end - start } : undefined;
};

/**
 * Tracks runs of NUL bytes across sequential chunks. Runs shorter than
 * MIN_ZERO_RUN_BYTES are ordinary content, not padding.
 */
export class ZeroRunTracker {
  #runStart: number | undefined;
  readonly #runs: ByteRange[] = [];
  #dropped = 0;

  constructor(private readonly maximum = MAX_RAW_INVENTORY_COVERAGE_RANGES) {}

  /** Runs past the budget were observed but not retained. */
  get truncated(): boolean {
    return this.#dropped > 0;
  }

  write(chunk: Uint8Array, baseOffset: number): void {
    for (let index = 0; index < chunk.length; index += 1) {
      if (chunk[index] === 0) {
        if (this.#runStart === undefined) this.#runStart = baseOffset + index;
      } else if (this.#runStart !== undefined) {
        this.#close(baseOffset + index);
      }
    }
  }

  finish(until: number): ByteRange[] {
    if (this.#runStart !== undefined) this.#close(until);
    return this.#runs;
  }

  #close(runEnd: number): void {
    const start = this.#runStart!;
    this.#runStart = undefined;
    if (runEnd - start < MIN_ZERO_RUN_BYTES) return;
    if (this.#runs.length >= this.maximum) {
      this.#dropped += 1;
      return;
    }
    this.#runs.push({ offset: start, length: runEnd - start });
  }
}

/** Shannon entropy of one byte sample, reusing the byte-entropy census. */
export const sampleEntropy = (bytes: Uint8Array): number => {
  const counts = wholeFileByteCounts();
  countByteValues(bytes, counts);
  return entropyFromCounts(counts, bytes.length);
};

/** Byte census over a bounded sample, so a large gap is never buffered whole. */
export class EntropySampler {
  readonly #counts = wholeFileByteCounts();
  #bytes = 0;

  constructor(readonly maximumBytes: number) {}

  get sampledBytes(): number {
    return this.#bytes;
  }

  write(chunk: Uint8Array): void {
    const wanted = Math.min(chunk.length, this.maximumBytes - this.#bytes);
    if (wanted <= 0) return;
    countByteValues(chunk.subarray(0, wanted), this.#counts);
    this.#bytes += wanted;
  }

  finish(): number {
    return entropyFromCounts(this.#counts, this.#bytes);
  }
}

/** CRC-32 (IEEE 802.3, gzip trailer) computed incrementally over counted bytes. */
export class Crc32 {
  static readonly #table = (() => {
    const table = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1)
        value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      table[index] = value >>> 0;
    }
    return table;
  })();

  #crc = 0xffffffff;

  write(chunk: Uint8Array): void {
    for (const byte of chunk)
      this.#crc =
        (Crc32.#table[(this.#crc ^ byte) & 0xff]! ^ (this.#crc >>> 8)) >>> 0;
  }

  digest(): number {
    return (this.#crc ^ 0xffffffff) >>> 0;
  }
}

const offsetSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

export const MAX_RAW_INVENTORY_CANDIDATES = 1024;

/**
 * Native root images the bounded artifact table leaves to the inventory
 * graph's classifier. Named here from the same magics the signature table
 * scans for, so a whole native file is routed to inspect_artifact instead of
 * reported as unrecognized. cafebabe doubles as a Java class file, so the
 * universal Mach-O claim needs a plausible architecture count.
 */
export const recognizeNativeRootFormat = (
  prefix: Uint8Array,
): "pe" | "elf" | "mach-o" | "mach-o-universal" | "dos-mz" | undefined => {
  if (prefix.length < 4) return undefined;
  if (
    prefix[0] === 0x7f &&
    prefix[1] === 0x45 &&
    prefix[2] === 0x4c &&
    prefix[3] === 0x46
  )
    return "elf";
  const word = readUint32At(prefix, 0, false);
  if (word === 0xfeedface || word === 0xfeedfacf) return "mach-o";
  const wordLe = readUint32At(prefix, 0, true);
  if (wordLe === 0xfeedface || wordLe === 0xfeedfacf) return "mach-o";
  if (word === 0xcafebabe && prefix.length >= 8) {
    const architectures = readUint32At(prefix, 4, false);
    if (architectures >= 1 && architectures <= 32) return "mach-o-universal";
    return undefined;
  }
  if (prefix[0] === 0x4d && prefix[1] === 0x5a)
    return confirmsPeSignature(prefix) ? "pe" : "dos-mz";
  return undefined;
};
export const MAX_RAW_INVENTORY_PROBED_STREAMS = 256;
export const MAX_RAW_INVENTORY_DECODED_BYTES = 16 * 1024 * 1024;
export const MAX_RAW_INVENTORY_GAP_ENTROPY_BYTES = 64 * 1024 * 1024;

export const inspectRawInventoryInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to the file",
  ),
  offset: offsetSchema
    .default(0)
    .describe("File offset where the examined window starts"),
  length: offsetSchema
    .optional()
    .describe("Examined window length in bytes; omit to examine through EOF"),
  max_candidates: z
    .number()
    .int()
    .min(1)
    .max(MAX_RAW_INVENTORY_CANDIDATES)
    .default(64)
    .describe(
      `Embedded candidates one call reports before paging with next_offset, 1 to ${String(MAX_RAW_INVENTORY_CANDIDATES)}`,
    ),
  probe_streams: z
    .boolean()
    .default(true)
    .describe(
      "Attempt a bounded decompression probe on zlib and gzip stream candidates",
    ),
  max_probed_streams: z
    .number()
    .int()
    .min(0)
    .max(MAX_RAW_INVENTORY_PROBED_STREAMS)
    .default(32)
    .describe(
      `Compressed-stream candidates one call decompresses, 0 to ${String(MAX_RAW_INVENTORY_PROBED_STREAMS)}`,
    ),
  max_decoded_bytes: z
    .number()
    .int()
    .min(4096)
    .max(MAX_RAW_INVENTORY_DECODED_BYTES)
    .default(1024 * 1024)
    .describe(
      `Largest decoded output one stream probe produces before it stops, 4096 to ${String(MAX_RAW_INVENTORY_DECODED_BYTES)}`,
    ),
  max_gap_entropy_bytes: z
    .number()
    .int()
    .min(0)
    .max(MAX_RAW_INVENTORY_GAP_ENTROPY_BYTES)
    .default(4 * 1024 * 1024)
    .describe(
      `Largest unexplained gap re-read for an entropy value, 0 to ${String(MAX_RAW_INVENTORY_GAP_ENTROPY_BYTES)}; larger gaps report entropy null`,
    ),
});

const rangeSchema = z.strictObject({
  offset: offsetSchema,
  length: offsetSchema,
});

const nextProbeSchema = z.strictObject({
  operation: z.string(),
  parameters: z.strictObject({
    path: z.string(),
    offset: offsetSchema.optional(),
    length: offsetSchema.optional(),
  }),
});

const streamProbeSchema = z.strictObject({
  encoded_extent: offsetSchema.nullable(),
  decoded_bytes: offsetSchema,
  clean_end: z.boolean(),
});

export const rawInventoryCandidateSchema = z.strictObject({
  kind: z.enum(RAW_INVENTORY_CANDIDATE_KINDS),
  offset: offsetSchema,
  extent: offsetSchema.nullable(),
  probe: streamProbeSchema.nullable(),
  next_probe: nextProbeSchema,
});

export const rawInventorySchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string(),
    bytes: offsetSchema,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  verdict: z.literal("unrecognised"),
  recognized_format: z.string().nullable(),
  leading_bytes_hex: z.string().regex(/^(?:[0-9a-f]{2}){0,16}$/u),
  window: rangeSchema,
  candidates: z.array(rawInventoryCandidateSchema),
  probed_streams: z.number().int().nonnegative(),
  coverage: z.strictObject({
    examined: z.array(rangeSchema),
    explained_by_candidates: z.array(rangeSchema),
    zero_padding: z.array(rangeSchema),
    gaps: z.array(
      z.strictObject({
        offset: offsetSchema,
        length: offsetSchema,
        entropy: z.number().min(0).max(8).nullable(),
        next_probe: nextProbeSchema,
      }),
    ),
    truncated: z
      .boolean()
      .describe(
        "More padding runs or gaps existed than the retained-range budget; the retained ranges are the first ones",
      ),
  }),
  complete: z.boolean(),
  next_offset: offsetSchema.nullable(),
  next_probes: z.array(nextProbeSchema),
  limitations: z.array(z.string()),
});
export type RawInventory = z.infer<typeof rawInventorySchema>;
export type RawInventoryCandidate = z.infer<typeof rawInventoryCandidateSchema>;
export type RawInventoryStreamProbe = z.infer<typeof streamProbeSchema>;
