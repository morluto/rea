import { byteToHex } from "../../kernel/byteToHex.js";
import { readUint16At, readUint32At } from "../binaryContainer.js";
import type {
  CorebootCbfsArchitecture,
  CorebootCbfsCompression,
  CorebootCbfsFileType,
  CorebootCbfsMasterHeader,
  CorebootFmapArea,
  CorebootFmapFlagName,
  CorebootFmapSummary,
} from "../formatMetadata/corebootCbfsMetadata.js";
import {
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
export const COREBOOT_FMAP_MAX_AREAS = 128;

export const COREBOOT_CBFS_HEADER_MAGIC = 0x4f524243; // 'ORBC' BE
export const COREBOOT_CBFS_HEADER_VERSION1 = 0x31313131; // '1111' BE
export const COREBOOT_CBFS_HEADER_VERSION2 = 0x31313132; // '1112' BE
export const COREBOOT_CBFS_HEADER_BYTES = 32;

export const COREBOOT_CBFS_FILE_MAGIC = "LARCHIVE";
export const COREBOOT_CBFS_FILE_HEADER_BYTES = 24;
export const COREBOOT_CBFS_LEGACY_STAGE_HEADER_BYTES = 28;
export const COREBOOT_CBFS_METADATA_MAX_BYTES = 256;
export const COREBOOT_CBFS_DEFAULT_ALIGNMENT = 64;
export const COREBOOT_CBFS_MAX_ENTRIES = 512;
export const COREBOOT_CBFS_PREFIX_SCAN_BYTES = 4096;

const ATTR_TAG_UNUSED = 0x00000000;
const ATTR_TAG_UNUSED2 = 0xffffffff;
const ATTR_TAG_COMPRESSION = 0x42435a4c; // 'BCZL'
const ATTR_TAG_HASH = 0x68736148; // 'hsaH'
const ATTR_TAG_STAGEHEADER = 0x53746748; // 'StgH'

const PAYLOAD_SEG_CODE = 0x434f4445; // 'CODE'
const PAYLOAD_SEG_DATA = 0x44415441; // 'DATA'
const PAYLOAD_SEG_BSS = 0x42535320; // 'BSS '
const PAYLOAD_SEG_ENTRY = 0x454e5452; // 'ENTR'
const PAYLOAD_SEG_DEPRECATED_PARAMS = 0x50415241; // 'PARA'
const PAYLOAD_SEG_BYTES = 24;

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
  return verMajor === 1 && nareas >= 1 && nareas <= COREBOOT_FMAP_MAX_AREAS;
};

const isPlausibleLarchiveAt = (bytes: Uint8Array, offset: number): boolean => {
  if (offset + COREBOOT_CBFS_FILE_HEADER_BYTES > bytes.length) return false;
  if (!hasAsciiAt(bytes, offset, COREBOOT_CBFS_FILE_MAGIC)) return false;
  const dataOff = readBe32(bytes, offset + 20);
  const attrOff = readBe32(bytes, offset + 16);
  if (
    dataOff < COREBOOT_CBFS_FILE_HEADER_BYTES ||
    dataOff > COREBOOT_CBFS_METADATA_MAX_BYTES ||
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
 * Recognize a Coreboot CBFS / FMAP ROM prefix:
 * - FMAP (`__FMAP__`) at offset 0 (standard modern Coreboot ROMs)
 * - Direct CBFS `LARCHIVE` header at offset 0 (extracted `COREBOOT` area)
 * - 64-byte-aligned `__FMAP__` or `LARCHIVE` CBFS header within the first 4 KiB
 */
export const hasCorebootCbfsSignature = (prefix: Uint8Array): boolean => {
  if (isPlausibleFmapAt(prefix, 0)) return true;
  if (isPlausibleLarchiveAt(prefix, 0)) return true;

  const limit = Math.min(prefix.length, COREBOOT_CBFS_PREFIX_SCAN_BYTES);
  for (
    let off = 64;
    off + COREBOOT_CBFS_FILE_HEADER_BYTES <= limit;
    off += 64
  ) {
    if (isPlausibleFmapAt(prefix, off)) return true;
    if (isPlausibleLarchiveAt(prefix, off)) {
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
  return false;
};

export type CorebootCbfsParseFailure =
  | ParseFailureError<"unrecognized">
  | ParseFailureError<"malformed">
  | ParseFailureError<"truncated">;

/** Locate the first valid `__FMAP__` header offset in a prefix buffer, if any. */
export const findFmapOffset = (
  bytes: Uint8Array,
  maxOffset = bytes.length,
): number | undefined => {
  const limit = Math.min(bytes.length, maxOffset);
  for (
    let off = 0;
    off + COREBOOT_FMAP_HEADER_BYTES <= limit;
    off += off === 0 ? 64 : 64
  ) {
    if (isPlausibleFmapAt(bytes, off)) return off;
  }
  // Fallback scan at 4-byte alignment if FMAP sits at an unusual offset (e.g. end of flash).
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
  const areasToParse = Math.min(nareas, COREBOOT_FMAP_MAX_AREAS);
  const omittedAreaCount = Math.max(0, nareas - areasToParse);
  const requiredBytes =
    offset +
    COREBOOT_FMAP_HEADER_BYTES +
    areasToParse * COREBOOT_FMAP_AREA_BYTES;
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
  for (let i = 0; i < areasToParse; i++) {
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
    omitted_area_count: omittedAreaCount,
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
}

/** Parse one `LARCHIVE` CBFS file header and its extended attributes from a <=256 B slice. */
export const parseCorebootCbfsFileHeader = (
  headerSlice: Uint8Array,
  fileOffset: number,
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

  if (
    dataOff < COREBOOT_CBFS_FILE_HEADER_BYTES ||
    dataOff > COREBOOT_CBFS_METADATA_MAX_BYTES
  ) {
    return err(
      malformedInput(
        "coreboot-cbfs",
        `CBFS entry at 0x${fileOffset.toString(16)} declares invalid data offset ${String(dataOff)}`,
        { offset: fileOffset + 20, field: "cbfs_file.offset" },
      ),
    );
  }
  if (dataOff > headerSlice.length) {
    return err(
      truncatedInput(
        "coreboot-cbfs",
        `CBFS entry metadata at 0x${fileOffset.toString(16)} requires ${String(dataOff)} bytes`,
        {
          offset: fileOffset,
          extent: {
            availableBytes: headerSlice.length,
            requiredBytes: dataOff,
          },
        },
      ),
    );
  }
  if (
    attrOff !== 0 &&
    (attrOff < COREBOOT_CBFS_FILE_HEADER_BYTES || attrOff > dataOff)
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
  const nameDecoded = decodeNulTerminatedText(
    headerSlice.subarray(COREBOOT_CBFS_FILE_HEADER_BYTES, nameLimit),
  );
  if (nameDecoded === null) {
    return err(
      malformedInput(
        "coreboot-cbfs",
        `CBFS entry filename at 0x${fileOffset.toString(16)} is not valid UTF-8`,
        { offset: fileOffset + 24, field: "cbfs_file.filename" },
      ),
    );
  }

  let compression: CorebootCbfsCompression = "none";
  let decompressedSize: number | null = null;
  let loadAddress: string | null = null;
  let entryOffset: number | null = null;
  let memoryLength: number | null = null;
  let declaredHashAlgorithm: "sha1" | "sha256" | "sha512" | null = null;
  let declaredHashHex: string | null = null;

  if (attrOff > 0 && attrOff < dataOff) {
    let pos = attrOff;
    while (pos + 8 <= dataOff) {
      const tag = readBe32(headerSlice, pos);
      const attrLen = readBe32(headerSlice, pos + 4);
      if (tag === ATTR_TAG_UNUSED || tag === ATTR_TAG_UNUSED2) break;
      if (attrLen < 8 || pos + attrLen > dataOff) break;

      if (tag === ATTR_TAG_COMPRESSION && attrLen >= 16) {
        const compRaw = readBe32(headerSlice, pos + 8);
        compression = COMPRESSION_NAMES[compRaw] ?? "unknown";
        decompressedSize = readBe32(headerSlice, pos + 12);
      } else if (tag === ATTR_TAG_STAGEHEADER && attrLen >= 24) {
        loadAddress = readHex64(headerSlice, pos + 8, false);
        entryOffset = readBe32(headerSlice, pos + 16);
        memoryLength = readBe32(headerSlice, pos + 20);
      } else if (tag === ATTR_TAG_HASH && attrLen >= 12) {
        const algoRaw = readBe32(headerSlice, pos + 8);
        const info = HASH_ALGO_INFO[algoRaw];
        if (info !== undefined && pos + 12 + info.bytes <= pos + attrLen) {
          declaredHashAlgorithm = info.name;
          declaredHashHex = bytesToHex(
            headerSlice.subarray(pos + 12, pos + 12 + info.bytes),
          );
        }
      }
      pos += attrLen;
    }
  }

  return ok({
    headerOffset: fileOffset,
    dataOffset: fileOffset + dataOff,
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
  });
};

/** Parse Coreboot SELF payload segment headers (CBFS_TYPE_SELF = 0x20). */
export const parseCorebootSelfPayloadHeader = (
  bytes: Uint8Array,
): {
  readonly entryPoint: string | null;
  readonly segmentCount: number;
} | null => {
  let segmentCount = 0;
  let entryPoint: string | null = null;
  for (
    let off = 0;
    off + PAYLOAD_SEG_BYTES <= bytes.length;
    off += PAYLOAD_SEG_BYTES
  ) {
    const segType = readBe32(bytes, off);
    if (segType === PAYLOAD_SEG_ENTRY) {
      entryPoint = readHex64(bytes, off + 12, false);
      return { entryPoint, segmentCount };
    }
    if (
      segType === PAYLOAD_SEG_CODE ||
      segType === PAYLOAD_SEG_DATA ||
      segType === PAYLOAD_SEG_BSS ||
      segType === PAYLOAD_SEG_DEPRECATED_PARAMS
    ) {
      segmentCount += 1;
    } else {
      break;
    }
  }
  return segmentCount > 0 ? { entryPoint, segmentCount } : null;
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

/** Normalize a CBFS filename into a safe relative POSIX path under `cbfs/`. */
export const normalizeCorebootCbfsEntryPath = (
  rawName: string,
  headerOffset: number,
  usedPaths: ReadonlySet<string>,
): { readonly path: string; readonly sanitized: boolean } => {
  const trimmed = rawName.replace(/^\/+/u, "");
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
  const base = safe
    ? `cbfs/${trimmed}`
    : `cbfs/entry_0x${headerOffset.toString(16)}.bin`;
  if (!usedPaths.has(base)) {
    return { path: base, sanitized: !safe };
  }
  return {
    path: `${base}__0x${headerOffset.toString(16)}`,
    sanitized: true,
  };
};

export const alignUp = (value: number, alignment: number): number => {
  const mask = alignment - 1;
  return (value + mask) & ~mask;
};
