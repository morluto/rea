import { z } from "zod";

import { BinaryReader } from "../binaryContainer.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import { parameterBudgetSchema } from "../parameterBudget.js";
import {
  malformedInput,
  truncatedInput,
  unrecognizedInput,
} from "../parseFailure.js";
import { peHeaderAnomaliesSchema } from "./peHeaderAnomalies.js";
import { PE_OVERLAY_FILE_BYTES } from "./peOverlay.js";

const uint = z.number().int().min(0).max(0xffffffff);

/** Format name carried by every NSIS parse failure. */
export const NSIS_FORMAT = "nsis-installer" as const;

/**
 * NSIS appends its data at a multiple of this many bytes from the start of
 * the file; the stub finds it by probing each such offset.
 */
export const NSIS_DATA_ALIGNMENT = 512 as const;

/** `struct firstheader` size: flags, siginfo, magic, two lengths. */
export const NSIS_FIRST_HEADER_BYTES = 28 as const;

/** The little-endian `siginfo` word, 0xDEADBEEF. */
export const NSIS_SIGINFO = 0xdeadbeef as const;

/** The 12-byte `magic` that follows `siginfo`. */
export const NSIS_MAGIC = "NullsoftInst" as const;

/** Bit set in the word after the first header when the header is compressed. */
const COMPRESSED_BIT = 0x80000000;

/** `FH_FLAGS_*` bits the NSIS format documents. */
export const NSIS_FLAG_UNINSTALL = 0x1;
export const NSIS_FLAG_SILENT = 0x2;
export const NSIS_FLAG_NO_CRC = 0x4;
export const NSIS_FLAG_FORCE_CRC = 0x8;
const NSIS_KNOWN_FLAGS = 0xf;

/** Every limitation the first-slice report states. */
export const NSIS_INSTALLER_LIMITATIONS = [
  "Only the first header and the leading bytes of the header block are read. The header block is not decompressed, so sections, pages, strings and the instruction stream are not inventoried.",
  "Compression is classified from the first bytes of the stream. Raw deflate has no signature and is reported when the stream matches neither LZMA nor bzip2.",
  "The CRC is located but not verified.",
] as const;

export type NsisCompression = "none" | "lzma" | "bzip2" | "deflate";

/** How the header block begins. */
export type NsisHeaderBlock =
  | {
      readonly layout: "non_solid";
      readonly compressed: boolean;
      /** Stored size of the header block that follows the size word. */
      readonly size: number;
      readonly compression: NsisCompression;
    }
  | {
      readonly layout: "solid";
      readonly compression: Exclude<NsisCompression, "none">;
    };

/** Facts the first header and the start of the header block declare. */
export interface NsisFirstHeader {
  readonly offset: number;
  readonly flags: number;
  readonly uninstaller: boolean;
  readonly silent: boolean;
  readonly no_crc: boolean;
  readonly force_crc: boolean;
  readonly unknown_flags: number;
  /** Declared size of the uncompressed header. */
  readonly header_length: number;
  /** Declared size of everything from the first header to the CRC. */
  readonly data_length: number;
  readonly data_end: number;
  readonly crc_offset: number | null;
  readonly header_block: NsisHeaderBlock;
}

/** An LZMA stream starts with the properties byte, a dictionary size, and a zero. */
const isLzmaStart = (head: Buffer): boolean => {
  if (head.length < 6 || head[0] !== 0x5d || head[5] !== 0) return false;
  const dictionarySize = new BinaryReader(head, true, NSIS_FORMAT).u32(1);
  return dictionarySize >= 4096 && dictionarySize <= 0x60000000;
};

const isBzip2Start = (head: Buffer): boolean =>
  head.length >= 2 && head[0] === 0x31 && (head[1] ?? 0xff) < 14;

const streamCompression = (head: Buffer): Exclude<NsisCompression, "none"> =>
  isLzmaStart(head) ? "lzma" : isBzip2Start(head) ? "bzip2" : "deflate";

const matchesAt = (bytes: Buffer, offset: number): boolean =>
  bytes.length - offset >= NSIS_FIRST_HEADER_BYTES &&
  new BinaryReader(bytes, true, NSIS_FORMAT).u32(offset + 4) === NSIS_SIGINFO &&
  bytes.toString("latin1", offset + 8, offset + 20) === NSIS_MAGIC;

/**
 * The aligned offset of the first header at or after `from`, or `undefined`.
 * Probes one offset per {@link NSIS_DATA_ALIGNMENT} bytes.
 */
export const findNsisFirstHeaderOffset = (
  bytes: Buffer,
  from: number,
): number | undefined => {
  const start = Math.ceil(from / NSIS_DATA_ALIGNMENT) * NSIS_DATA_ALIGNMENT;
  for (
    let offset = start;
    offset + NSIS_FIRST_HEADER_BYTES <= bytes.length;
    offset += NSIS_DATA_ALIGNMENT
  )
    if (matchesAt(bytes, offset)) return offset;
  return undefined;
};

/** Decode the first header at `offset` and classify the header block. */
export const readNsisFirstHeader = (
  bytes: Buffer,
  offset: number,
): NsisFirstHeader => {
  if (!matchesAt(bytes, offset))
    throw unrecognizedInput(
      NSIS_FORMAT,
      "No NSIS first header at this offset",
      {
        offset,
      },
    );
  const reader = new BinaryReader(bytes, true, NSIS_FORMAT);
  const flags = reader.u32(offset);
  const headerLength = reader.u32(offset + 20);
  const dataLength = reader.u32(offset + 24);
  const noCrc = (flags & NSIS_FLAG_NO_CRC) !== 0;
  // The data length counts the first header, the blocks, and the CRC.
  const minimum = NSIS_FIRST_HEADER_BYTES + 4 + (noCrc ? 0 : 4);
  if (dataLength < minimum)
    throw malformedInput(
      NSIS_FORMAT,
      `The declared data length ${String(dataLength)} is smaller than the ${String(minimum)} bytes a first header, header size word and CRC occupy`,
      { offset: offset + 24, field: "length_of_all_following_data" },
    );
  if (headerLength === 0)
    throw malformedInput(NSIS_FORMAT, "The declared header length is zero", {
      offset: offset + 20,
      field: "length_of_header",
    });
  const dataEnd = offset + dataLength;
  if (dataEnd > bytes.length)
    throw truncatedInput(
      NSIS_FORMAT,
      `The first header declares ${String(dataLength)} data bytes but only ${String(bytes.length - offset)} remain`,
      {
        offset,
        field: "length_of_all_following_data",
        extent: {
          availableBytes: bytes.length - offset,
          requiredBytes: dataLength,
        },
      },
    );
  const streamOffset = offset + NSIS_FIRST_HEADER_BYTES;
  const streamEnd = noCrc ? dataEnd : dataEnd - 4;
  const head = bytes.subarray(
    streamOffset,
    Math.min(streamEnd, streamOffset + 16),
  );
  return {
    offset,
    flags,
    uninstaller: (flags & NSIS_FLAG_UNINSTALL) !== 0,
    silent: (flags & NSIS_FLAG_SILENT) !== 0,
    no_crc: noCrc,
    force_crc: (flags & NSIS_FLAG_FORCE_CRC) !== 0,
    unknown_flags: (flags & ~NSIS_KNOWN_FLAGS) >>> 0,
    header_length: headerLength,
    data_length: dataLength,
    data_end: dataEnd,
    crc_offset: noCrc ? null : dataEnd - 4,
    header_block: classifyHeaderBlock(
      head,
      streamEnd - streamOffset,
      headerLength,
    ),
  };
};

/**
 * Resolve how the header block is framed before reading any byte as a
 * compressor signature: a block size word can itself look like the start of a
 * bzip2 stream (a 1,841-byte block starts `31 07 00 00`).
 *
 * 1. A stored block's size equals the declared uncompressed header length.
 * 2. A compressed non-solid block has the high bit set, fits the data, and
 *    holds an LZMA or bzip2 stream.
 * 3. A solid LZMA stream starts with its own properties, dictionary size and a
 *    zero byte. Its dictionary size can set the high bit, so this runs before
 *    a size word that merely fits.
 * 4. Any other word that fits the data frames a non-solid block.
 * 5. Otherwise the stream is solid bzip2 or, by elimination, raw deflate.
 */
const classifyHeaderBlock = (
  head: Buffer,
  available: number,
  headerLength: number,
): NsisHeaderBlock => {
  const word = new BinaryReader(head, true, NSIS_FORMAT).u32(0);
  const compressed = (word & COMPRESSED_BIT) !== 0;
  const size = (word & ~COMPRESSED_BIT) >>> 0;
  const fits = size + 4 <= available;
  const inner = head.subarray(4);
  if (!compressed && fits && size === headerLength)
    return {
      layout: "non_solid",
      compressed: false,
      size,
      compression: "none",
    };
  if (compressed && fits && (isLzmaStart(inner) || isBzip2Start(inner)))
    return {
      layout: "non_solid",
      compressed: true,
      size,
      compression: streamCompression(inner),
    };
  if (isLzmaStart(head)) return { layout: "solid", compression: "lzma" };
  if (fits)
    return {
      layout: "non_solid",
      compressed,
      size,
      compression: compressed ? "deflate" : "none",
    };
  if (isBzip2Start(head)) return { layout: "solid", compression: "bzip2" };
  return { layout: "solid", compression: "deflate" };
};

/** Input of `inspect_nsis_installer`; the file budget is the PE overlay budget. */
export const inspectNsisInstallerInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to an NSIS installer",
  ),
  max_file_bytes: parameterBudgetSchema(PE_OVERLAY_FILE_BYTES).describe(
    "Maximum stable artifact bytes to read (default 64 MiB)",
  ),
});
export type InspectNsisInstallerInput = z.infer<
  typeof inspectNsisInstallerInputSchema
>;

const nsisInstallerObjectSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string().min(1),
    sha256: digestSchema,
    bytes: uint,
  }),
  format: z.enum(["pe32", "pe32-plus"]),
  machine: uint,
  image_end: uint,
  first_header_offset: uint,
  flags: uint,
  uninstaller: z.boolean(),
  silent: z.boolean(),
  no_crc: z.boolean(),
  force_crc: z.boolean(),
  unknown_flags: uint,
  header_length: uint,
  data_length: uint,
  data_end: uint,
  crc_offset: uint.nullable(),
  trailing_bytes: uint,
  header_block: z.discriminatedUnion("layout", [
    z.strictObject({
      layout: z.literal("non_solid"),
      compressed: z.boolean(),
      size: uint,
      compression: z.enum(["none", "lzma", "bzip2", "deflate"]),
    }),
    z.strictObject({
      layout: z.literal("solid"),
      compression: z.enum(["lzma", "bzip2", "deflate"]),
    }),
  ]),
  header_anomalies: peHeaderAnomaliesSchema.optional(),
  limitations: z.array(z.string().min(1)),
});

/** Validate the layout facts a provider reported against each other. */
export const nsisInstallerSchema = nsisInstallerObjectSchema.refine(
  (report) =>
    report.artifact.bytes >= report.data_end &&
    report.image_end <= report.first_header_offset &&
    report.first_header_offset % NSIS_DATA_ALIGNMENT === 0 &&
    report.data_end === report.first_header_offset + report.data_length &&
    report.trailing_bytes === report.artifact.bytes - report.data_end &&
    report.crc_offset === (report.no_crc ? null : report.data_end - 4),
  "NSIS installer layout facts disagree.",
);
export type NsisInstaller = z.infer<typeof nsisInstallerSchema>;
