import { byteToHex } from "../../kernel/byteToHex.js";
import { readUint16At, readUint32At } from "../binaryContainer.js";
import type {
  CorebootCbfsArchitecture,
  CorebootCbfsCompression,
  CorebootCbfsEntryUnreadableField,
  CorebootCbfsFileType,
  CorebootCbfsMasterHeader,
  CorebootFmapArea,
  CorebootFmapFlagName,
  CorebootFmapSummary,
} from "../formatMetadata/corebootCbfsMetadata.js";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  unrecognizedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

/**
 * Coreboot Flash Map (`__FMAP__`) and Coreboot Filesystem (`LARCHIVE` / `ORBC`)
 * offline parser following Coreboot `cbfs_serialized.h` and `flashmap/fmap.h`.
 * Read-only: parses FMAP regions, CBFS master header, `LARCHIVE` file records,
 * extended attributes (compression, stage header, file hash), and SELF payload
 * segment headers without decompressing, decrypting, or executing payloads.
 */

export const COREBOOT_FMAP_MAGIC = "__FMAP__";
export const COREBOOT_FMAP_HEADER_BYTES = 56;
export const COREBOOT_FMAP_AREA_BYTES = 42;
export const COREBOOT_FMAP_MAX_AREAS = 1024;
export const COREBOOT_FMAP_AREAS_LIMIT = "coreboot-fmap.area_count";

export const COREBOOT_CBFS_HEADER_MAGIC = 0x4f524243; // 'ORBC' BE
export const COREBOOT_CBFS_HEADER_VERSION1 = 0x31313131; // '1111' BE
export const COREBOOT_CBFS_HEADER_VERSION2 = 0x31313132; // '1112' BE
export const COREBOOT_CBFS_HEADER_BYTES = 32;

export const COREBOOT_CBFS_FILE_MAGIC = "LARCHIVE";
export const COREBOOT_CBFS_FILE_HEADER_BYTES = 24;
export const COREBOOT_CBFS_LEGACY_STAGE_HEADER_BYTES = 28;
export const COREBOOT_CBFS_METADATA_MAX_BYTES = 256;
export const COREBOOT_CBFS_METADATA_EXTENDED_MAX_BYTES = 4096;
export const COREBOOT_CBFS_DEFAULT_ALIGNMENT = 64;
export const COREBOOT_CBFS_MAX_RECORDS = 16_384;
export const COREBOOT_CBFS_MAX_PATH_DEPTH = 16;
export const COREBOOT_CBFS_MAX_DIRECTORY_NODES = 16_384;
export const COREBOOT_CBFS_MAX_PATH_BYTES = 4 * 1024 * 1024;
export const COREBOOT_CBFS_PREFIX_SCAN_BYTES = 4096;
export const COREBOOT_CBFS_SELF_SEGMENT_BYTES = 28;
export const COREBOOT_CBFS_SELF_MAX_SEGMENTS = 64;
export const COREBOOT_CBFS_SELF_HEADER_PROBE_BYTES =
  COREBOOT_CBFS_SELF_MAX_SEGMENTS * COREBOOT_CBFS_SELF_SEGMENT_BYTES;

const ATTR_TAG_UNUSED = 0x00000000;
const ATTR_TAG_UNUSED2 = 0xffffffff;
const ATTR_TAG_COMPRESSION = 0x42435a4c; // 'BCZL'
const ATTR_TAG_HASH = 0x68736148; // 'hsaH'
const ATTR_TAG_PADDING = 0x47444150; // 'GNDP'
const ATTR_TAG_STAGEHEADER = 0x53746748; // 'StgH'

const PAYLOAD_SEG_CODE = 0x434f4445; // 'CODE'
const PAYLOAD_SEG_DATA = 0x44415441; // 'DATA'
const PAYLOAD_SEG_BSS = 0x42535320; // 'BSS '
const PAYLOAD_SEG_ENTRY = 0x454e5452; // 'ENTR'
const PAYLOAD_SEG_DEPRECATED_PARAMS = 0x50415241; // 'PARA'

export const COREBOOT_CBFS_INVENTORY_SCOPE =
  "Coreboot CBFS inventory parses FMAP (__FMAP__) area tables, CBFS master headers (ORBC), LARCHIVE file entries, extended attributes (compression, stage load/entry headers, declared hashes), and SELF payload segment headers, exposing non-empty CBFS members as raw carrier byte slices under cbfs/. Compressed members (LZMA, LZ4, Zstd) stay stored as-is and are not decompressed; declared hashes are recorded without verification and nothing is executed.";

const FILE_TYPE_NAMES: Readonly<Record<number, CorebootCbfsFileType>> = {
  0x00000000: "deleted",
  0xffffffff: "empty",
  0x01: "bootblock",
  0x02: "cbfsheader",
  0x10: "legacy-stage",
  0x11: "stage",
  0x20: "self",
  0x21: "fit-payload",
  0x30: "optionrom",
  0x40: "bootsplash",
  0x50: "raw",
  0x51: "vsa",
  0x52: "mbi",
  0x53: "microcode",
  0x54: "intel-fit",
  0x60: "fsp",
  0x61: "mrc",
  0x62: "mma",
  0x63: "efi",
  0x70: "struct",
  0x80: "amdfw",
  0xaa: "cmos-default",
  0xab: "spd",
  0xac: "mrc-cache",
  0x01aa: "cmos-layout",
};

const ARCHITECTURE_NAMES: Readonly<Record<number, CorebootCbfsArchitecture>> = {
  0x00000001: "x86",
  0x00000010: "arm",
  0x0000aa64: "aarch64",
  0x00000100: "mips",
  0xc001d0de: "riscv",
  0x407570ff: "ppc64",
  0xffffffff: "unknown",
};

const COMPRESSION_NAMES: Readonly<Record<number, CorebootCbfsCompression>> = {
  0: "none",
  1: "lzma",
  2: "lz4",
  3: "zstd",
};

const HASH_ALGO_INFO: Readonly<
  Record<
    number,
    { readonly name: "sha1" | "sha256" | "sha512"; readonly bytes: number }
  >
> = {
  1: { name: "sha1", bytes: 20 },
  2: { name: "sha256", bytes: 32 },
  3: { name: "sha512", bytes: 64 },
};

const readBe32 = (bytes: Uint8Array, offset: number): number =>
  readUint32At(bytes, offset, false);

const readLe32 = (bytes: Uint8Array, offset: number): number =>
  readUint32At(bytes, offset, true);

const readLe16 = (bytes: Uint8Array, offset: number): number =>
  readUint16At(bytes, offset, true);

const readHex64 = (
  bytes: Uint8Array,
  offset: number,
  littleEndian: boolean,
): string => {
  const lo = readUint32At(bytes, offset, littleEndian);
  const hi = readUint32At(bytes, offset + 4, littleEndian);
  const value = littleEndian
    ? (BigInt(hi) << 32n) | BigInt(lo)
    : (BigInt(lo) << 32n) | BigInt(hi);
  return `0x${value.toString(16)}`;
};

const hasAsciiAt = (
  bytes: Uint8Array,
  offset: number,
  ascii: string,
): boolean => {
  if (offset < 0 || offset + ascii.length > bytes.length) return false;
  for (let i = 0; i < ascii.length; i++) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
};

const bytesToHex = (bytes: Uint8Array): string => {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += byteToHex(bytes[i]!);
  return out;
};

const decodeNulTerminatedText = (bytes: Uint8Array): string | null => {
  let end = bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) {
      end = i;
      break;
    }
  }
  return decodeUtf8PreservingBomOrNull(bytes.subarray(0, end));
};

const isPlausibleFmapAt = (bytes: Uint8Array, offset: number): boolean => {
  if (offset + COREBOOT_FMAP_HEADER_BYTES > bytes.length) return false;
  if (!hasAsciiAt(bytes, offset, COREBOOT_FMAP_MAGIC)) return false;
  const verMajor = bytes[offset + 8]!;
  const nareas = readLe16(bytes, offset + 54);
  return verMajor === 1 && nareas >= 1;
};

const isPlausibleLarchiveAt = (
  bytes: Uint8Array,
  offset: number,
  fileSize?: number,
): boolean => {
  if (offset + COREBOOT_CBFS_FILE_HEADER_BYTES > bytes.length) return false;
  if (!hasAsciiAt(bytes, offset, COREBOOT_CBFS_FILE_MAGIC)) return false;
  const dataOff = readBe32(bytes, offset + 20);
  const attrOff = readBe32(bytes, offset + 16);
  // cbfs_file.offset may include alignment padding (e.g. 4096 bytes for XIP
  // stages or FSP) well beyond CBFS_METADATA_MAX_SIZE.
  const maxOffsetBound =
    fileSize !== undefined ? fileSize - offset : 16 * 1024 * 1024;
  if (
    dataOff < COREBOOT_CBFS_FILE_HEADER_BYTES ||
    dataOff > maxOffsetBound ||
    dataOff % 4 !== 0
  ) {
    return false;
  }
  if (
    attrOff !== 0 &&
    (attrOff < COREBOOT_CBFS_FILE_HEADER_BYTES ||
      attrOff > dataOff ||
      attrOff % 4 !== 0)
  ) {
    return false;
  }
  return true;
};

/**
 * Decode the x86 top-of-ROM EOF-4 signed relative pointer to a legacy Coreboot
 * CBFS master header (`ORBC`). Returns the candidate file offset when in bounds
 * and clear of the 4-byte trailing pointer, or `null` otherwise.
 */
export const resolveCorebootCbfsEofHeaderOffset = (
  tail4: Uint8Array,
  fileSize: number,
): number | null => {
  if (tail4.length < 4 || fileSize < COREBOOT_CBFS_HEADER_BYTES + 4) {
    return null;
  }
  const relSigned = readLe32(tail4, 0) | 0;
  if (relSigned >= 0) return null;
  const candOff = fileSize + relSigned;
  if (candOff < 0 || candOff + COREBOOT_CBFS_HEADER_BYTES > fileSize - 4) {
    return null;
  }
  return candOff;
};

const isAdmissibleEofMasterHeader = (
  header: CorebootCbfsMasterHeader | null,
  fileSize: number,
): boolean =>
  header !== null &&
  header.version !== "unknown" &&
  header.rom_size > 0 &&
  header.cbfs_offset < fileSize;

/**
 * Probe whether a legacy Coreboot ROM without FMAP ends with a valid x86 EOF-4
 * relative pointer to an `ORBC` master header whose `cbfs_offset` lies in bounds.
 * Reads at most 36 bytes (4-byte trailer + 32-byte master header).
 */
export const hasCorebootCbfsEofMasterHeader = async (
  fileSize: number,
  readRange: (offset: number, length: number) => Promise<Uint8Array>,
): Promise<boolean> => {
  if (fileSize < COREBOOT_CBFS_HEADER_BYTES + 4) return false;
  const tail = await readRange(fileSize - 4, 4);
  const candOff = resolveCorebootCbfsEofHeaderOffset(tail, fileSize);
  if (candOff === null) return false;
  const hdrBytes = await readRange(candOff, COREBOOT_CBFS_HEADER_BYTES);
  return isAdmissibleEofMasterHeader(
    parseCorebootCbfsMasterHeader(hdrBytes, candOff),
    fileSize,
  );
};

/**
 * Recognize a Coreboot CBFS / FMAP ROM anchored directly at byte offset 0
 * (`__FMAP__` at 0 or direct `LARCHIVE` at 0). Safe to evaluate ahead of other
 * root-anchored formats because an embedded ROM inside DfuSe/FIT/etc. does not
 * start at byte 0.
 */
export const hasCorebootCbfsRootSignature = (
  prefix: Uint8Array,
  fileSize?: number,
): boolean =>
  isPlausibleFmapAt(prefix, 0) || isPlausibleLarchiveAt(prefix, 0, fileSize);

/**
 * Recognize interior Coreboot CBFS / FMAP signatures past offset 0:
 * - Interior FMAP (`__FMAP__`) via `findFmapOffset` (64-byte aligned, then 4-byte fallback)
 * - 64-byte-aligned `cbfs master header` (`0x02`) `LARCHIVE` with `ORBC` within 4 KiB
 * - Legacy x86 EOF-4 relative pointer to a valid `ORBC` master header when the
 *   full image is present in `prefix` (larger files use `hasCorebootCbfsEofMasterHeader`)
 */
export const hasCorebootCbfsInteriorSignature = (
  prefix: Uint8Array,
  fileSize?: number,
): boolean => {
  if (findFmapOffset(prefix, COREBOOT_CBFS_PREFIX_SCAN_BYTES) !== undefined) {
    return true;
  }

  const limit = Math.min(prefix.length, COREBOOT_CBFS_PREFIX_SCAN_BYTES);
  for (
    let off = 64;
    off + COREBOOT_CBFS_FILE_HEADER_BYTES <= limit;
    off += 64
  ) {
    if (isPlausibleLarchiveAt(prefix, off, fileSize)) {
      const type = readBe32(prefix, off + 12);
      const dataOff = readBe32(prefix, off + 20);
      if (
        type === 0x02 &&
        off + dataOff + 8 <= prefix.length &&
        readBe32(prefix, off + dataOff) === COREBOOT_CBFS_HEADER_MAGIC
      ) {
        return true;
      }
    }
  }
  const totalSize = fileSize ?? prefix.length;
  if (
    prefix.length >= totalSize &&
    totalSize >= COREBOOT_CBFS_HEADER_BYTES + 4
  ) {
    const candOff = resolveCorebootCbfsEofHeaderOffset(
      prefix.subarray(totalSize - 4, totalSize),
      totalSize,
    );
    if (candOff !== null) {
      return isAdmissibleEofMasterHeader(
        parseCorebootCbfsMasterHeader(
          prefix.subarray(candOff, candOff + COREBOOT_CBFS_HEADER_BYTES),
          candOff,
        ),
        totalSize,
      );
    }
  }
  return false;
};

/** Recognize either a root-anchored or interior Coreboot CBFS / FMAP signature. */
export const hasCorebootCbfsSignature = (
  prefix: Uint8Array,
  fileSize?: number,
): boolean =>
  hasCorebootCbfsRootSignature(prefix, fileSize) ||
  hasCorebootCbfsInteriorSignature(prefix, fileSize);

export type CorebootCbfsParseFailure =
  | ParseFailureError<"unrecognized">
  | ParseFailureError<"malformed">
  | ParseFailureError<"truncated">
  | ParseFailureError<"limit">;

/** Locate the first valid `__FMAP__` header offset in a prefix buffer, if any. */
export const findFmapOffset = (
  bytes: Uint8Array,
  maxOffset = bytes.length,
): number | undefined => {
  const limit = Math.min(bytes.length, maxOffset);
  for (let off = 0; off + COREBOOT_FMAP_HEADER_BYTES <= limit; off += 64) {
    if (isPlausibleFmapAt(bytes, off)) return off;
  }
  // Fallback scan at 4-byte alignment if FMAP sits at a non-64-byte offset.
  for (let off = 0; off + COREBOOT_FMAP_HEADER_BYTES <= limit; off += 4) {
    if (isPlausibleFmapAt(bytes, off)) return off;
  }
  return undefined;
};

const decodeFmapFlags = (raw: number): readonly CorebootFmapFlagName[] => {
  const flags: CorebootFmapFlagName[] = [];
  if ((raw & 1) !== 0) flags.push("static");
  if ((raw & 2) !== 0) flags.push("compressed");
  if ((raw & 4) !== 0) flags.push("ro");
  if ((raw & 8) !== 0) flags.push("preserve");
  return flags;
};

/** Parse a Coreboot Flash Map (`__FMAP__`) structure starting at `offset` within `bytes`. */
export const parseCorebootFmap = (
  bytes: Uint8Array,
  offset: number,
  carrierFileSize: number,
): Result<CorebootFmapSummary, CorebootCbfsParseFailure> => {
  if (offset + COREBOOT_FMAP_HEADER_BYTES > bytes.length) {
    return err(
      truncatedInput("coreboot-cbfs", "Coreboot FMAP header is truncated", {
        offset,
        extent: {
          availableBytes: bytes.length,
          requiredBytes: offset + COREBOOT_FMAP_HEADER_BYTES,
        },
      }),
    );
  }
  if (!hasAsciiAt(bytes, offset, COREBOOT_FMAP_MAGIC)) {
    return err(
      unrecognizedInput("coreboot-cbfs", "missing __FMAP__ signature", {
        offset,
      }),
    );
  }

  const verMajor = bytes[offset + 8]!;
  const verMinor = bytes[offset + 9]!;
  const baseAddress = readHex64(bytes, offset + 10, true);
  const declaredSize = readLe32(bytes, offset + 18);
  const nameDecoded = decodeNulTerminatedText(
    bytes.subarray(offset + 22, offset + 54),
  );
  if (nameDecoded === null) {
    return err(
      malformedInput("coreboot-cbfs", "Coreboot FMAP name is not valid UTF-8", {
        offset: offset + 22,
        field: "fmap.name",
      }),
    );
  }
  const nareas = readLe16(bytes, offset + 54);
  if (nareas > COREBOOT_FMAP_MAX_AREAS) {
    return err(
      decodeLimit(
        "coreboot-cbfs",
        `Coreboot FMAP declares ${String(nareas)} areas, exceeding the fixed ${String(COREBOOT_FMAP_MAX_AREAS)}-area representation allowance`,
        {
          name: COREBOOT_FMAP_AREAS_LIMIT,
          maximum: COREBOOT_FMAP_MAX_AREAS,
          required: nareas,
        },
        { offset: offset + 54, field: "fmap.nareas" },
      ),
    );
  }
  const requiredBytes =
    offset + COREBOOT_FMAP_HEADER_BYTES + nareas * COREBOOT_FMAP_AREA_BYTES;
  if (requiredBytes > bytes.length) {
    return err(
      truncatedInput(
        "coreboot-cbfs",
        `Coreboot FMAP declares ${String(nareas)} areas requiring ${String(requiredBytes)} bytes`,
        {
          offset,
          field: "fmap.areas",
          extent: {
            availableBytes: bytes.length,
            requiredBytes,
          },
        },
      ),
    );
  }

  const areas: CorebootFmapArea[] = [];
  for (let i = 0; i < nareas; i++) {
    const aOff =
      offset + COREBOOT_FMAP_HEADER_BYTES + i * COREBOOT_FMAP_AREA_BYTES;
    const areaOffset = readLe32(bytes, aOff);
    const areaSize = readLe32(bytes, aOff + 4);
    const areaName = decodeNulTerminatedText(
      bytes.subarray(aOff + 8, aOff + 40),
    );
    if (areaName === null) {
      return err(
        malformedInput(
          "coreboot-cbfs",
          `Coreboot FMAP area ${String(i)} name is not valid UTF-8`,
          { offset: aOff + 8, field: "fmap_area.name" },
        ),
      );
    }
    const flagsRaw = readLe16(bytes, aOff + 40);
    const presentInFile =
      areaSize > 0 && areaOffset + areaSize <= carrierFileSize;
    areas.push({
      name: areaName,
      offset: areaOffset,
      size: areaSize,
      flags_raw: flagsRaw,
      flags: [...decodeFmapFlags(flagsRaw)],
      present_in_file: presentInFile,
    });
  }

  return ok({
    offset,
    version_major: verMajor,
    version_minor: verMinor,
    base_address: baseAddress,
    declared_size: declaredSize,
    name: nameDecoded,
    area_count: nareas,
    omitted_area_count: 0,
    areas,
  });
};

/** Parse a 32-byte big-endian CBFS Master Header (`ORBC`). */
export const parseCorebootCbfsMasterHeader = (
  bytes: Uint8Array,
  headerFileOffset: number,
): CorebootCbfsMasterHeader | null => {
  if (bytes.length < COREBOOT_CBFS_HEADER_BYTES) return null;
  if (readBe32(bytes, 0) !== COREBOOT_CBFS_HEADER_MAGIC) return null;
  const versionRaw = readBe32(bytes, 4);
  const version =
    versionRaw === COREBOOT_CBFS_HEADER_VERSION1
      ? "v1"
      : versionRaw === COREBOOT_CBFS_HEADER_VERSION2
        ? "v2"
        : "unknown";
  const romSize = readBe32(bytes, 8);
  const bootblockSize = readBe32(bytes, 12);
  const alignRaw = readBe32(bytes, 16);
  const alignment =
    alignRaw > 0 && alignRaw <= 4096 && (alignRaw & (alignRaw - 1)) === 0
      ? alignRaw
      : COREBOOT_CBFS_DEFAULT_ALIGNMENT;
  const cbfsOffset = readBe32(bytes, 20);
  const archRaw = readBe32(bytes, 24);
  const architecture = ARCHITECTURE_NAMES[archRaw] ?? "unknown";
  return {
    offset: headerFileOffset,
    version,
    version_raw: versionRaw,
    rom_size: romSize,
    bootblock_size: bootblockSize,
    alignment,
    cbfs_offset: cbfsOffset,
    architecture,
    architecture_raw: archRaw,
  };
};

export interface ParsedCorebootCbfsFileHeader {
  readonly headerOffset: number;
  readonly dataOffset: number;
  readonly relativeDataOffset: number;
  readonly dataLength: number;
  readonly fileType: CorebootCbfsFileType;
  readonly fileTypeRaw: number;
  readonly name: string;
  readonly compression: CorebootCbfsCompression;
  readonly decompressedSize: number | null;
  readonly loadAddress: string | null;
  readonly entryOffset: number | null;
  readonly memoryLength: number | null;
  readonly declaredHashAlgorithm: "sha1" | "sha256" | "sha512" | null;
  readonly declaredHashHex: string | null;
  readonly unreadableFields: readonly CorebootCbfsEntryUnreadableField[];
  readonly attributeLimitations: readonly string[];
  /** True when the filename or attribute chain extends past `headerSlice` before terminating. */
  readonly metadataTruncatedBySlice: boolean;
}

const isUniformPadding = (
  bytes: Uint8Array,
  start: number,
  end: number,
): boolean => {
  if (start >= end) return true;
  const first = bytes[start]!;
  if (first !== 0x00 && first !== 0xff) return false;
  for (let i = start + 1; i < end; i++) {
    if (bytes[i] !== first) return false;
  }
  return true;
};

/**
 * Parse one `LARCHIVE` CBFS file header and its extended attributes.
 * `cbfs_file.offset` (`dataOff`) is the total distance from `LARCHIVE` to the
 * payload, which Coreboot may pad for alignment (e.g. 4096 bytes for XIP
 * stages or FSP) without requiring the full padded gap to be buffered.
 */
export const parseCorebootCbfsFileHeader = (
  headerSlice: Uint8Array,
  fileOffset: number,
  options: {
    readonly availableRegionBytes?: number;
    /** Defer UTF-8 name validation when an initial small slice cuts the filename before NUL. */
    readonly allowPartialSlice?: boolean;
    /** Skip allocating per-entry detail strings once the reader's detailed-warning budget is reached. */
    readonly omitDetailedAttributeLimitations?: boolean;
  } = {},
): Result<ParsedCorebootCbfsFileHeader, CorebootCbfsParseFailure> => {
  if (headerSlice.length < COREBOOT_CBFS_FILE_HEADER_BYTES) {
    return err(
      truncatedInput("coreboot-cbfs", "CBFS LARCHIVE header is truncated", {
        offset: fileOffset,
        extent: {
          availableBytes: headerSlice.length,
          requiredBytes: COREBOOT_CBFS_FILE_HEADER_BYTES,
        },
      }),
    );
  }
  if (!hasAsciiAt(headerSlice, 0, COREBOOT_CBFS_FILE_MAGIC)) {
    return err(
      unrecognizedInput("coreboot-cbfs", "missing LARCHIVE magic", {
        offset: fileOffset,
      }),
    );
  }

  const dataLength = readBe32(headerSlice, 8);
  const fileTypeRaw = readBe32(headerSlice, 12);
  const attrOff = readBe32(headerSlice, 16);
  const dataOff = readBe32(headerSlice, 20);
  const availableBytes = options.availableRegionBytes ?? headerSlice.length;

  if (dataOff < COREBOOT_CBFS_FILE_HEADER_BYTES || dataOff % 4 !== 0) {
    return err(
      malformedInput(
        "coreboot-cbfs",
        `CBFS entry at 0x${fileOffset.toString(16)} declares invalid data offset ${String(dataOff)}`,
        { offset: fileOffset + 20, field: "cbfs_file.offset" },
      ),
    );
  }
  if (dataOff > availableBytes) {
    return err(
      truncatedInput(
        "coreboot-cbfs",
        `CBFS entry metadata at 0x${fileOffset.toString(16)} requires ${String(dataOff)} bytes`,
        {
          offset: fileOffset,
          extent: {
            availableBytes,
            requiredBytes: dataOff,
          },
        },
      ),
    );
  }
  if (
    attrOff !== 0 &&
    (attrOff < COREBOOT_CBFS_FILE_HEADER_BYTES ||
      attrOff > dataOff ||
      attrOff % 4 !== 0)
  ) {
    return err(
      malformedInput(
        "coreboot-cbfs",
        `CBFS entry at 0x${fileOffset.toString(16)} declares invalid attributes_offset ${String(attrOff)}`,
        { offset: fileOffset + 16, field: "cbfs_file.attributes_offset" },
      ),
    );
  }

  const nameLimit = attrOff > 0 ? attrOff : dataOff;
  const readableNameEnd = Math.min(nameLimit, headerSlice.length);
  let nameNulIndex = -1;
  for (let i = COREBOOT_CBFS_FILE_HEADER_BYTES; i < readableNameEnd; i++) {
    if (headerSlice[i] === 0) {
      nameNulIndex = i;
      break;
    }
  }
  let metadataTruncatedBySlice = false;
  const nameTruncatedBySlice = nameNulIndex < 0 && readableNameEnd < nameLimit;
  if (nameTruncatedBySlice) {
    metadataTruncatedBySlice = true;
    // Never run strict UTF-8 decoding on a partial slice that may have split a
    // multi-byte character across the initial read boundary.
    if (options.allowPartialSlice === true) {
      return ok({
        headerOffset: fileOffset,
        dataOffset: fileOffset + dataOff,
        relativeDataOffset: dataOff,
        dataLength,
        fileType: FILE_TYPE_NAMES[fileTypeRaw] ?? "unknown",
        fileTypeRaw,
        name: "",
        compression: "unknown",
        decompressedSize: null,
        loadAddress: null,
        entryOffset: null,
        memoryLength: null,
        declaredHashAlgorithm: null,
        declaredHashHex: null,
        unreadableFields: [],
        attributeLimitations: [],
        metadataTruncatedBySlice: true,
      });
    }
  }
  let nameDecoded = "";
  const attributeLimitations: string[] = [];
  const unreadableFields = new Set<CorebootCbfsEntryUnreadableField>();
  const omitDetails = options.omitDetailedAttributeLimitations === true;
  let hasAttributeWarning = false;
  if (nameTruncatedBySlice) {
    unreadableFields.add("compression");
    unreadableFields.add("decompressed_size");
    hasAttributeWarning = true;
    if (!omitDetails) {
      attributeLimitations.push(
        `CBFS filename at 0x${fileOffset.toString(16)} exceeds the ${String(headerSlice.length)}-byte metadata read window without NUL termination; entry name and remaining metadata are unknown.`,
      );
    }
  } else {
    const decoded = decodeUtf8PreservingBomOrNull(
      headerSlice.subarray(
        COREBOOT_CBFS_FILE_HEADER_BYTES,
        nameNulIndex >= 0 ? nameNulIndex : readableNameEnd,
      ),
    );
    if (decoded === null) {
      return err(
        malformedInput(
          "coreboot-cbfs",
          `CBFS entry filename at 0x${fileOffset.toString(16)} is not valid UTF-8`,
          { offset: fileOffset + 24, field: "cbfs_file.filename" },
        ),
      );
    }
    nameDecoded = decoded;
  }

  let compression: CorebootCbfsCompression = nameTruncatedBySlice
    ? "unknown"
    : "none";
  let sawValidCompression = false;
  let sawValidStageHeader = false;
  let sawValidHash = false;
  let attributeChainIncomplete = false;
  let decompressedSize: number | null = null;
  let loadAddress: string | null = null;
  let entryOffset: number | null = null;
  let memoryLength: number | null = null;
  let declaredHashAlgorithm: "sha1" | "sha256" | "sha512" | null = null;
  let declaredHashHex: string | null = null;

  // Aggregate repeated malformed attributes with scalar counters inside the walk
  // so a crafted header full of short attributes never allocates unbounded strings.
  let shortBczlCount = 0;
  let firstShortBczlOffset = 0;
  let firstShortBczlLen = 0;
  let unknownBczlCount = 0;
  let firstUnknownBczlOffset = 0;
  let firstUnknownBczlAlgo = 0;
  let shortStghCount = 0;
  let firstShortStghOffset = 0;
  let firstShortStghLen = 0;
  let shortHashCount = 0;
  let firstShortHashOffset = 0;
  let firstShortHashLen = 0;
  let badDigestCount = 0;
  let firstBadDigestOffset = 0;
  let firstBadDigestAlgo = 0;
  let firstBadDigestLen = 0;

  if (attrOff > 0 && attrOff < dataOff) {
    let pos = attrOff;
    while (pos < dataOff) {
      if (dataOff - pos < 8) {
        if (headerSlice.length < dataOff) {
          metadataTruncatedBySlice = true;
          attributeChainIncomplete = true;
        } else if (!isUniformPadding(headerSlice, pos, dataOff)) {
          attributeChainIncomplete = true;
          hasAttributeWarning = true;
          if (!omitDetails) {
            attributeLimitations.push(
              `CBFS attribute chain at 0x${fileOffset.toString(16)} ends with ${String(dataOff - pos)} non-erased trailing byte(s); subsequent attributes are unknown.`,
            );
          }
          if (!sawValidCompression) compression = "unknown";
        }
        break;
      }
      if (pos + 8 > headerSlice.length) {
        metadataTruncatedBySlice = true;
        attributeChainIncomplete = true;
        break;
      }
      const tag = readBe32(headerSlice, pos);
      const attrLen = readBe32(headerSlice, pos + 4);
      if (tag === ATTR_TAG_UNUSED || tag === ATTR_TAG_UNUSED2) break;
      if (attrLen < 8 || attrLen % 4 !== 0 || pos + attrLen > dataOff) {
        attributeChainIncomplete = true;
        hasAttributeWarning = true;
        if (!omitDetails) {
          attributeLimitations.push(
            `CBFS attribute 0x${tag.toString(16)} at 0x${(fileOffset + pos).toString(16)} declares invalid length ${String(attrLen)} within header offset ${String(dataOff)}; remaining attributes (including compression) are unknown.`,
          );
        }
        if (!sawValidCompression) compression = "unknown";
        break;
      }
      if (tag === ATTR_TAG_PADDING) {
        // Coreboot GNDP padding bridges alignment gaps to dataOff without requiring full buffering.
        pos += attrLen;
        continue;
      }
      if (pos + attrLen > headerSlice.length) {
        metadataTruncatedBySlice = true;
        attributeChainIncomplete = true;
        break;
      }

      if (tag === ATTR_TAG_COMPRESSION) {
        if (attrLen < 16) {
          compression = "unknown";
          decompressedSize = null;
          sawValidCompression = false;
          unreadableFields.add("compression");
          unreadableFields.add("decompressed_size");
          if (shortBczlCount === 0) {
            firstShortBczlOffset = fileOffset + pos;
            firstShortBczlLen = attrLen;
          }
          shortBczlCount += 1;
        } else {
          const compRaw = readBe32(headerSlice, pos + 8);
          const compName = COMPRESSION_NAMES[compRaw];
          compression = compName ?? "unknown";
          decompressedSize = readBe32(headerSlice, pos + 12);
          if (compName === undefined) {
            sawValidCompression = false;
            unreadableFields.add("compression");
            if (unknownBczlCount === 0) {
              firstUnknownBczlOffset = fileOffset + pos;
              firstUnknownBczlAlgo = compRaw;
            }
            unknownBczlCount += 1;
          } else {
            sawValidCompression = true;
          }
        }
      } else if (tag === ATTR_TAG_STAGEHEADER) {
        if (attrLen < 24) {
          loadAddress = null;
          entryOffset = null;
          memoryLength = null;
          sawValidStageHeader = false;
          unreadableFields.add("load_address");
          unreadableFields.add("entry_offset");
          unreadableFields.add("memory_length");
          if (shortStghCount === 0) {
            firstShortStghOffset = fileOffset + pos;
            firstShortStghLen = attrLen;
          }
          shortStghCount += 1;
        } else {
          loadAddress = readHex64(headerSlice, pos + 8, false);
          entryOffset = readBe32(headerSlice, pos + 16);
          memoryLength = readBe32(headerSlice, pos + 20);
          sawValidStageHeader = true;
        }
      } else if (tag === ATTR_TAG_HASH) {
        if (attrLen < 12) {
          declaredHashAlgorithm = null;
          declaredHashHex = null;
          sawValidHash = false;
          unreadableFields.add("declared_hash_algorithm");
          unreadableFields.add("declared_hash_hex");
          if (shortHashCount === 0) {
            firstShortHashOffset = fileOffset + pos;
            firstShortHashLen = attrLen;
          }
          shortHashCount += 1;
        } else {
          const algoRaw = readBe32(headerSlice, pos + 8);
          const info = HASH_ALGO_INFO[algoRaw];
          if (info === undefined || pos + 12 + info.bytes > pos + attrLen) {
            declaredHashAlgorithm = null;
            declaredHashHex = null;
            sawValidHash = false;
            unreadableFields.add("declared_hash_algorithm");
            unreadableFields.add("declared_hash_hex");
            if (badDigestCount === 0) {
              firstBadDigestOffset = fileOffset + pos;
              firstBadDigestAlgo = algoRaw;
              firstBadDigestLen = attrLen;
            }
            badDigestCount += 1;
          } else {
            declaredHashAlgorithm = info.name;
            declaredHashHex = bytesToHex(
              headerSlice.subarray(pos + 12, pos + 12 + info.bytes),
            );
            sawValidHash = true;
          }
        }
      }
      pos += attrLen;
    }
  }

  if (
    shortBczlCount > 0 ||
    unknownBczlCount > 0 ||
    shortStghCount > 0 ||
    shortHashCount > 0 ||
    badDigestCount > 0
  ) {
    hasAttributeWarning = true;
  }
  if (!omitDetails) {
    const more = (count: number) =>
      count > 1 ? ` (and ${String(count - 1)} more in this header)` : "";
    if (shortBczlCount > 0) {
      attributeLimitations.push(
        `CBFS BCZL compression attribute at 0x${firstShortBczlOffset.toString(16)}${more(shortBczlCount)} is undersized (${String(firstShortBczlLen)} < 16 bytes); compression is unknown.`,
      );
    }
    if (unknownBczlCount > 0) {
      attributeLimitations.push(
        `CBFS BCZL compression attribute at 0x${firstUnknownBczlOffset.toString(16)}${more(unknownBczlCount)} declares unknown algorithm ${String(firstUnknownBczlAlgo)}.`,
      );
    }
    if (shortStghCount > 0) {
      attributeLimitations.push(
        `CBFS StgH stage-header attribute at 0x${firstShortStghOffset.toString(16)}${more(shortStghCount)} is undersized (${String(firstShortStghLen)} < 24 bytes); stage load metadata was not decoded.`,
      );
    }
    if (shortHashCount > 0) {
      attributeLimitations.push(
        `CBFS hsaH hash attribute at 0x${firstShortHashOffset.toString(16)}${more(shortHashCount)} is undersized (${String(firstShortHashLen)} < 12 bytes); declared hash was not decoded.`,
      );
    }
    if (badDigestCount > 0) {
      attributeLimitations.push(
        `CBFS hsaH hash attribute at 0x${firstBadDigestOffset.toString(16)}${more(badDigestCount)} declares unsupported or undersized digest (algorithm ${String(firstBadDigestAlgo)}, length ${String(firstBadDigestLen)} bytes); declared hash was not decoded.`,
      );
    }
  } else if (hasAttributeWarning) {
    attributeLimitations.push(
      "CBFS entry metadata contains decode limitations (detailed per-entry messages capped).",
    );
  }

  if (attributeChainIncomplete || metadataTruncatedBySlice) {
    if (!sawValidCompression) {
      unreadableFields.add("compression");
      unreadableFields.add("decompressed_size");
    }
    if (!sawValidStageHeader) {
      unreadableFields.add("load_address");
      unreadableFields.add("entry_offset");
      unreadableFields.add("memory_length");
    }
    if (!sawValidHash) {
      unreadableFields.add("declared_hash_algorithm");
      unreadableFields.add("declared_hash_hex");
    }
  }

  return ok({
    headerOffset: fileOffset,
    dataOffset: fileOffset + dataOff,
    relativeDataOffset: dataOff,
    dataLength,
    fileType: FILE_TYPE_NAMES[fileTypeRaw] ?? "unknown",
    fileTypeRaw,
    name: nameDecoded,
    compression,
    decompressedSize,
    loadAddress,
    entryOffset,
    memoryLength,
    declaredHashAlgorithm,
    declaredHashHex,
    unreadableFields: [...unreadableFields].sort(),
    attributeLimitations,
    metadataTruncatedBySlice,
  });
};

export type CorebootSelfTableTermination =
  | "entry"
  | "truncated-by-probe"
  | "missing-entry"
  | "unknown-segment-type";

export interface ParsedCorebootSelfPayloadHeader {
  readonly entryPoint: string | null;
  readonly segmentCount: number;
  /**
   * Whether any CODE/DATA segment declares SELF-level compression.
   * `false` only when terminated by `ENTR` and every CODE/DATA segment uses
   * `compression === 0`; `null` when incomplete or an unknown compression code
   * was encountered.
   */
  readonly segmentsCompressed: boolean | null;
  /** How the SELF segment table walk terminated; only `"entry"` is complete. */
  readonly termination: CorebootSelfTableTermination;
  readonly unexpectedSegmentOffset: number | null;
  readonly unexpectedSegmentType: number | null;
}

/**
 * Parse Coreboot SELF payload segment headers (CBFS_TYPE_SELF = 0x20).
 * Each `struct cbfs_payload_segment` is 28 bytes (including trailing 4-byte `mem_len`).
 * Every missing `ENTR` terminator or unknown segment tag is reported explicitly so
 * callers never treat an incomplete table as complete coverage.
 */
export const parseCorebootSelfPayloadHeader = (
  bytes: Uint8Array,
  totalPayloadLength = bytes.length,
): ParsedCorebootSelfPayloadHeader => {
  let segmentCount = 0;
  let hasCompressedSegment = false;
  let hasUnknownSegmentCompression = false;
  for (
    let off = 0;
    off + COREBOOT_CBFS_SELF_SEGMENT_BYTES <= bytes.length;
    off += COREBOOT_CBFS_SELF_SEGMENT_BYTES
  ) {
    const segType = readBe32(bytes, off);
    if (segType === PAYLOAD_SEG_ENTRY) {
      return {
        entryPoint: readHex64(bytes, off + 12, false),
        segmentCount,
        segmentsCompressed: hasUnknownSegmentCompression
          ? null
          : hasCompressedSegment,
        termination: "entry",
        unexpectedSegmentOffset: null,
        unexpectedSegmentType: null,
      };
    }
    if (
      segType === PAYLOAD_SEG_CODE ||
      segType === PAYLOAD_SEG_DATA ||
      segType === PAYLOAD_SEG_BSS ||
      segType === PAYLOAD_SEG_DEPRECATED_PARAMS
    ) {
      segmentCount += 1;
      if (segType === PAYLOAD_SEG_CODE || segType === PAYLOAD_SEG_DATA) {
        const compRaw = readBe32(bytes, off + 4);
        const compName = COMPRESSION_NAMES[compRaw];
        if (compName === undefined) {
          hasUnknownSegmentCompression = true;
        } else if (compName !== "none") {
          hasCompressedSegment = true;
        }
      }
    } else {
      return {
        entryPoint: null,
        segmentCount,
        segmentsCompressed: null,
        termination: "unknown-segment-type",
        unexpectedSegmentOffset: off,
        unexpectedSegmentType: segType,
      };
    }
  }
  return {
    entryPoint: null,
    segmentCount,
    segmentsCompressed: null,
    termination:
      totalPayloadLength > bytes.length
        ? "truncated-by-probe"
        : "missing-entry",
    unexpectedSegmentOffset: null,
    unexpectedSegmentType: null,
  };
};

export interface ParsedCorebootLegacyStageHeader {
  readonly compression: CorebootCbfsCompression;
  readonly loadAddress: string;
  readonly entryOffset: number | null;
  readonly memoryLength: number;
}

/**
 * Parse a legacy Coreboot `CBFS_TYPE_LEGACY_STAGE` (0x10) 28-byte little-endian
 * `struct cbfs_stage` subheader (`compression`, `entry`, `load`, `len`, `memlen`).
 */
export const parseCorebootLegacyStageHeader = (
  bytes: Uint8Array,
  entryDataLength: number,
): ParsedCorebootLegacyStageHeader | null => {
  if (
    bytes.length < COREBOOT_CBFS_LEGACY_STAGE_HEADER_BYTES ||
    entryDataLength < COREBOOT_CBFS_LEGACY_STAGE_HEADER_BYTES
  ) {
    return null;
  }
  const compressionRaw = readLe32(bytes, 0);
  const entry =
    (BigInt(readLe32(bytes, 8)) << 32n) | BigInt(readLe32(bytes, 4));
  const load =
    (BigInt(readLe32(bytes, 16)) << 32n) | BigInt(readLe32(bytes, 12));
  const storedLen = readLe32(bytes, 20);
  const memLen = readLe32(bytes, 24);
  if (
    storedLen > entryDataLength - COREBOOT_CBFS_LEGACY_STAGE_HEADER_BYTES ||
    (storedLen === 0 && memLen === 0)
  ) {
    return null;
  }
  const entryOffset =
    entry >= load && entry - load <= 0xffff_ffffn ? Number(entry - load) : null;
  return {
    compression: COMPRESSION_NAMES[compressionRaw] ?? "unknown",
    loadAddress: `0x${load.toString(16)}`,
    entryOffset,
    memoryLength: memLen,
  };
};

export interface CorebootCbfsPathRegistry {
  readonly files: Set<string>;
  readonly directories: Set<string>;
  retainedPathBytes: number;
}

/** Track allocated CBFS POSIX paths, implied directories, and retained path bytes. */
export const createCorebootCbfsPathRegistry = (): CorebootCbfsPathRegistry => ({
  files: new Set<string>(),
  directories: new Set<string>(["cbfs"]),
  retainedPathBytes: 4,
});

const utf8ByteLength = (text: string): number => {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

const countSlashes = (text: string): number => {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 47) count += 1;
  }
  return count;
};

const ancestorDirectories = (path: string): string[] => {
  const dirs: string[] = [];
  let idx = path.indexOf("/");
  while (idx >= 0) {
    dirs.push(path.slice(0, idx));
    idx = path.indexOf("/", idx + 1);
  }
  return dirs;
};

const pathConflicts = (
  candidate: string,
  registry: CorebootCbfsPathRegistry,
): boolean => {
  if (registry.files.has(candidate) || registry.directories.has(candidate)) {
    return true;
  }
  for (const dir of ancestorDirectories(candidate)) {
    if (registry.files.has(dir)) return true;
  }
  return false;
};

export type CorebootCbfsPathAllocation =
  | { readonly ok: true; readonly path: string; readonly sanitized: boolean }
  | { readonly ok: false; readonly requiredBytes: number };

const commitAllocatedPath = (
  rawNameBytes: number,
  chosenPath: string,
  sanitized: boolean,
  registry: CorebootCbfsPathRegistry,
): CorebootCbfsPathAllocation => {
  const dirs = ancestorDirectories(chosenPath);
  let addedBytes = rawNameBytes + utf8ByteLength(chosenPath);
  for (const dir of dirs) {
    if (!registry.directories.has(dir)) {
      addedBytes += utf8ByteLength(dir);
    }
  }
  const nextTotal = registry.retainedPathBytes + addedBytes;
  if (nextTotal > COREBOOT_CBFS_MAX_PATH_BYTES) {
    return { ok: false, requiredBytes: nextTotal };
  }
  registry.retainedPathBytes = nextTotal;
  registry.files.add(chosenPath);
  for (const dir of dirs) {
    registry.directories.add(dir);
  }
  return { ok: true, path: chosenPath, sanitized };
};

const allocateFlatPath = (
  stem: string,
  registry: CorebootCbfsPathRegistry,
): string => {
  if (!pathConflicts(stem, registry)) return stem;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${stem}_${String(suffix)}`;
    if (!pathConflicts(candidate, registry)) return candidate;
  }
};

/**
 * Allocate a collision-free relative POSIX path under `cbfs/` for a flat CBFS
 * key while bounding expanded path depth, implied directory nodes, and total
 * retained path/prefix bytes before allocation. Deep keys (> 16 segments) or
 * keys that would exceed the directory-node bound flatten directly under
 * `cbfs/`, while preserving the original CBFS key in metadata.
 */
export const normalizeCorebootCbfsEntryPath = (
  rawName: string,
  headerOffset: number,
  registry: CorebootCbfsPathRegistry,
): CorebootCbfsPathAllocation => {
  const rawNameBytes = utf8ByteLength(rawName);
  if (
    registry.retainedPathBytes + rawNameBytes >
    COREBOOT_CBFS_MAX_PATH_BYTES
  ) {
    return {
      ok: false,
      requiredBytes: registry.retainedPathBytes + rawNameBytes,
    };
  }

  const trimmed = rawName.replace(/^\/+/u, "");
  const offsetTag = `0x${headerOffset.toString(16)}`;
  const slashCount = countSlashes(trimmed);
  const exceedsHierarchyBound =
    slashCount >= COREBOOT_CBFS_MAX_PATH_DEPTH ||
    registry.directories.size + slashCount > COREBOOT_CBFS_MAX_DIRECTORY_NODES;

  if (exceedsHierarchyBound) {
    const flat = allocateFlatPath(`cbfs/entry_${offsetTag}.bin`, registry);
    return commitAllocatedPath(rawNameBytes, flat, true, registry);
  }

  const parts = trimmed.split("/");
  const safe =
    trimmed.length > 0 &&
    !trimmed.includes("\\") &&
    parts.every(
      (part) =>
        part.length > 0 &&
        part !== "." &&
        part !== ".." &&
        !/[\x00-\x1f\x7f]/u.test(part),
    );
  const base = safe ? `cbfs/${trimmed}` : `cbfs/entry_${offsetTag}.bin`;
  if (!pathConflicts(base, registry)) {
    return commitAllocatedPath(rawNameBytes, base, !safe, registry);
  }

  // Prefer keeping directory structure when no ancestor is already a file;
  // flatten slashes into underscores when an ancestor prefix is already a file.
  const firstFallback = `${base}__${offsetTag}`;
  if (!pathConflicts(firstFallback, registry)) {
    return commitAllocatedPath(rawNameBytes, firstFallback, true, registry);
  }

  const flatStem =
    safe && trimmed.length <= 200
      ? `cbfs/${trimmed.replaceAll("/", "_")}__${offsetTag}`
      : `cbfs/entry_${offsetTag}`;
  const flat = allocateFlatPath(flatStem, registry);
  return commitAllocatedPath(rawNameBytes, flat, true, registry);
};

export const alignUp = (value: number, alignment: number): number => {
  if (alignment <= 1) return Math.max(0, value);
  return Math.ceil(value / alignment) * alignment;
};
