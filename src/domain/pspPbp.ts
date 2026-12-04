import { byteToHex } from "../kernel/byteToHex.js";
import { createBinaryReaderCache } from "./binaryContainer.js";
import {
  PSP_PBP_SLOTS,
  type PspPbpEntryMetadata,
  type PspPbpMetadata,
  type PspPbpParamSfo,
  type PspPbpParamSfoEntry,
  type PspPbpSlot,
} from "./formatMetadata/packageAndGameMetadata.js";
import { decodeLimit, malformedInput, truncatedInput } from "./parseFailure.js";
import { strictUtf8Decoder } from "./strictUtf8.js";

export type { PspPbpMetadata, PspPbpParamSfo, PspPbpSlot };

/**
 * Sony PSP PBP container (`\x00PBP`) and embedded `PARAM.SFO` (`\x00PSF`)
 * table. PBP stores a 40-byte little-endian header holding magic, version and
 * eight monotonically increasing section offsets. `PARAM.SFO` holds UTF-8 and
 * uint32 metadata entries. `DATA.PSP` is observed only by its leading 4 bytes
 * to distinguish unencrypted ELF from `~PSP` encrypted PRX payloads without
 * decrypting or executing anything.
 */
export const PSP_PBP_FORMAT = "psp-pbp" as const;

/** Fixed size of the PBP container header: magic, version, and 8 uint32 offsets. */
export const PSP_PBP_HEADER_BYTES = 40;
/** Fixed size of the PARAM.SFO (`\x00PSF`) header. */
export const PSP_SFO_HEADER_BYTES = 20;
/** Fixed size of one PARAM.SFO index table entry. */
const PSP_SFO_INDEX_ENTRY_BYTES = 16;

/** Maximum PARAM.SFO byte length decoded into structured metadata (256 KiB). */
export const PSP_PBP_MAX_PARAM_SFO_BYTES = 256 * 1024;
/** Named limit raised when PARAM.SFO exceeds {@link PSP_PBP_MAX_PARAM_SFO_BYTES}. */
export const PSP_PBP_PARAM_SFO_BYTES_LIMIT = "psp_pbp.param_sfo_bytes";

/** Maximum PARAM.SFO entry count decoded into structured metadata. */
export const PSP_PBP_MAX_PARAM_SFO_ENTRIES = 256;
/** Named limit raised when PARAM.SFO entry_count exceeds {@link PSP_PBP_MAX_PARAM_SFO_ENTRIES}. */
export const PSP_PBP_PARAM_SFO_ENTRIES_LIMIT = "psp_pbp.param_sfo_entries";

/**
 * Maximum decoded PARAM.SFO metadata bytes (keys, strings, hex at 2 bytes per
 * source byte, and 4 bytes per uint32) retained across all entries (512 KiB).
 * Entries may reuse one key or data range, so this is counted per entry.
 */
export const PSP_PBP_MAX_PARAM_SFO_DECODED_BYTES =
  2 * PSP_PBP_MAX_PARAM_SFO_BYTES;
/** Named limit raised when decoded PARAM.SFO metadata exceeds {@link PSP_PBP_MAX_PARAM_SFO_DECODED_BYTES}. */
export const PSP_PBP_PARAM_SFO_DECODED_BYTES_LIMIT =
  "psp_pbp.param_sfo_decoded_bytes";

const SFO_FORMAT_BINARY = 0x0004;
const SFO_FORMAT_UTF8 = 0x0204;
const SFO_FORMAT_UINT32 = 0x0404;

// A leading U+FEFF in an SFO key or value is field content, not an encoding
// signature: keep it so `\uFEFFTITLE` stays distinct from `TITLE`.
const utf8Strict = strictUtf8Decoder("preserve");

const readerFor = createBinaryReaderCache(true, PSP_PBP_FORMAT);

const hexBytes = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byteToHex(byte)).join("");

const decodeStrictUtf8 = (bytes: Uint8Array): string | undefined => {
  try {
    return utf8Strict.decode(bytes);
  } catch {
    return undefined;
  }
};

/** True when leading bytes start with the 4-byte `\x00PBP` signature. */
export const hasPspPbpMagic = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 &&
  bytes[0] === 0x00 &&
  bytes[1] === 0x50 &&
  bytes[2] === 0x42 &&
  bytes[3] === 0x50;

const hasPsfMagic = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 &&
  bytes[0] === 0x00 &&
  bytes[1] === 0x50 &&
  bytes[2] === 0x53 &&
  bytes[3] === 0x46;

export type PspPbpClaim =
  | { readonly state: "recognized" }
  | { readonly state: "refused"; readonly reason: string };

/**
 * Claim a Sony PSP PBP container from leading bytes and total file size.
 * A file with `\x00PBP` magic shorter than the 40-byte header is refused so
 * binary target resolution and inventory agree on the same truncated boundary.
 */
export const pspPbpRecognition = (
  prefix: Uint8Array,
  fileSize: number,
): PspPbpClaim | undefined => {
  if (!hasPspPbpMagic(prefix)) return undefined;
  if (!Number.isSafeInteger(fileSize) || fileSize < PSP_PBP_HEADER_BYTES)
    return {
      state: "refused",
      reason: `PSP PBP header needs ${String(PSP_PBP_HEADER_BYTES)} bytes; the file has ${String(fileSize)}`,
    };
  return { state: "recognized" };
};

/** One parsed PBP slot with its declared range and whether it fits the file. */
export interface PspPbpParsedSlot {
  readonly slot: PspPbpSlot;
  readonly slotIndex: number;
  readonly offset: number;
  readonly length: number;
  readonly inBounds: boolean;
}

/** Validated PBP header facts before reading PARAM.SFO or DATA.PSP magic. */
export interface PspPbpHeader {
  readonly versionRaw: number;
  readonly versionMajor: number;
  readonly versionMinor: number;
  readonly fileBytes: number;
  readonly headerGapBytes: number;
  readonly slots: readonly PspPbpParsedSlot[];
  readonly limitations: readonly string[];
}

/**
 * Parse and validate the 40-byte PBP header. Offsets before byte 40 or
 * non-monotonic offsets are malformed. Offsets or declared section ends past
 * `fileSize` are recorded as limitations and excluded from listed regions.
 */
export const parsePspPbpHeader = (
  headerBytes: Uint8Array,
  fileSize: number,
): PspPbpHeader => {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0)
    throw malformedInput(
      PSP_PBP_FORMAT,
      `PSP PBP length ${String(fileSize)} is not a byte count.`,
      { offset: 0, field: "file_bytes" },
    );
  if (
    fileSize < PSP_PBP_HEADER_BYTES ||
    headerBytes.length < PSP_PBP_HEADER_BYTES
  )
    throw truncatedInput(
      PSP_PBP_FORMAT,
      `PSP PBP header needs ${String(PSP_PBP_HEADER_BYTES)} bytes; the file has ${String(Math.min(fileSize, headerBytes.length))}.`,
      {
        offset: 0,
        field: "header",
        extent: {
          availableBytes: Math.min(fileSize, headerBytes.length),
          requiredBytes: PSP_PBP_HEADER_BYTES,
        },
      },
    );
  if (!hasPspPbpMagic(headerBytes))
    throw malformedInput(
      PSP_PBP_FORMAT,
      "PSP PBP magic (00 50 42 50) is absent from the first 4 bytes.",
      { offset: 0, field: "magic" },
    );

  const reader = readerFor(headerBytes);
  const versionRaw = reader.u32(4);
  const versionMajor = (versionRaw >>> 16) & 0xffff;
  const versionMinor = versionRaw & 0xffff;

  const offsets: number[] = [];
  for (let index = 0; index < PSP_PBP_SLOTS.length; index += 1) {
    const slotOffset = reader.u32(8 + index * 4);
    const slotName = PSP_PBP_SLOTS[index]!;
    if (slotOffset < PSP_PBP_HEADER_BYTES)
      throw malformedInput(
        PSP_PBP_FORMAT,
        `PSP PBP slot ${slotName} offset ${String(slotOffset)} lies inside the 40-byte header.`,
        { offset: 8 + index * 4, field: `offsets[${String(index)}]` },
      );
    if (index > 0 && slotOffset < offsets[index - 1]!)
      throw malformedInput(
        PSP_PBP_FORMAT,
        `PSP PBP slot ${slotName} offset ${String(slotOffset)} precedes ${PSP_PBP_SLOTS[index - 1]!} offset ${String(offsets[index - 1]!)}.`,
        { offset: 8 + index * 4, field: `offsets[${String(index)}]` },
      );
    offsets.push(slotOffset);
  }

  const limitations: string[] = [];
  const headerGapBytes = offsets[0]! - PSP_PBP_HEADER_BYTES;
  if (headerGapBytes > 0)
    limitations.push(
      `PSP PBP header has ${String(headerGapBytes)} unattributed gap bytes between offset ${String(PSP_PBP_HEADER_BYTES)} and ${PSP_PBP_SLOTS[0]} offset ${String(offsets[0]!)}.`,
    );

  const slots: PspPbpParsedSlot[] = [];
  for (let index = 0; index < PSP_PBP_SLOTS.length; index += 1) {
    const slot = PSP_PBP_SLOTS[index]!;
    const offset = offsets[index]!;
    const nextOffset =
      index + 1 < PSP_PBP_SLOTS.length ? offsets[index + 1]! : fileSize;
    if (offset > fileSize) {
      const length = index + 1 < PSP_PBP_SLOTS.length ? nextOffset - offset : 0;
      limitations.push(
        `PSP PBP slot ${slot} offset ${String(offset)} lies past the ${String(fileSize)}-byte file; it is omitted from inventory.`,
      );
      slots.push({ slot, slotIndex: index, offset, length, inBounds: false });
      continue;
    }
    if (nextOffset > fileSize) {
      const length = nextOffset - offset;
      limitations.push(
        `PSP PBP slot ${slot} (${String(offset)}..${String(nextOffset)}) extends past the ${String(fileSize)}-byte file; it is omitted from inventory.`,
      );
      slots.push({ slot, slotIndex: index, offset, length, inBounds: false });
      continue;
    }
    slots.push({
      slot,
      slotIndex: index,
      offset,
      length: nextOffset - offset,
      inBounds: true,
    });
  }

  return {
    versionRaw,
    versionMajor,
    versionMinor,
    fileBytes: fileSize,
    headerGapBytes,
    slots,
    limitations,
  };
};

/**
 * Enforce the fixed byte allowance on PARAM.SFO before reading its bytes from
 * the carrier. Returns undefined when PARAM.SFO is absent, out-of-bounds, or
 * within the 256 KiB ceiling.
 */
export const checkParamSfoByteLimit = (slot: PspPbpParsedSlot): void => {
  if (!slot.inBounds || slot.length === 0) return;
  if (slot.length > PSP_PBP_MAX_PARAM_SFO_BYTES)
    throw decodeLimit(
      PSP_PBP_FORMAT,
      `PSP PBP PARAM.SFO is ${String(slot.length)} bytes. The fixed ceiling is ${String(PSP_PBP_MAX_PARAM_SFO_BYTES)} bytes (256 KiB). This release has no runtime override.`,
      {
        name: PSP_PBP_PARAM_SFO_BYTES_LIMIT,
        maximum: PSP_PBP_MAX_PARAM_SFO_BYTES,
        required: slot.length,
      },
      { offset: slot.offset, field: "param_sfo" },
    );
};

/** Result of decoding an embedded PARAM.SFO (`\x00PSF`) section. */
export interface DecodedParamSfo {
  readonly paramSfo: PspPbpParamSfo | null;
  readonly limitations: readonly string[];
}

/**
 * Decode an embedded `PARAM.SFO` (`\x00PSF`) table. Exceeding the fixed byte,
 * entry, or decoded-byte ceiling throws a named `decodeLimit`. Any malformed structure leaves
 * `paramSfo: null` with a limitation so the rest of the PBP remains readable.
 * A summary key repeated with conflicting values leaves that summary field
 * `null` with one limitation while every entry stays listed in `entries`.
 */
export const parseParamSfo = (bytes: Uint8Array): DecodedParamSfo => {
  if (bytes.length > PSP_PBP_MAX_PARAM_SFO_BYTES)
    throw decodeLimit(
      PSP_PBP_FORMAT,
      `PSP PBP PARAM.SFO is ${String(bytes.length)} bytes. The fixed ceiling is ${String(PSP_PBP_MAX_PARAM_SFO_BYTES)} bytes (256 KiB). This release has no runtime override.`,
      {
        name: PSP_PBP_PARAM_SFO_BYTES_LIMIT,
        maximum: PSP_PBP_MAX_PARAM_SFO_BYTES,
        required: bytes.length,
      },
      { offset: 0, field: "param_sfo" },
    );
  if (bytes.length < PSP_SFO_HEADER_BYTES)
    return {
      paramSfo: null,
      limitations: [
        `PARAM.SFO is ${String(bytes.length)} bytes, shorter than the 20-byte PSF header; metadata was not decoded.`,
      ],
    };
  if (!hasPsfMagic(bytes))
    return {
      paramSfo: null,
      limitations: [
        "PARAM.SFO does not begin with the 4-byte PSF magic (00 50 53 46); metadata was not decoded.",
      ],
    };

  const reader = readerFor(bytes);
  const versionRaw = reader.u32(4);
  const versionMajor = versionRaw & 0xff;
  const versionMinor = (versionRaw >>> 8) & 0xff;
  const keyTableStart = reader.u32(8);
  const dataTableStart = reader.u32(12);
  const entryCount = reader.u32(16);

  const indexEnd =
    PSP_SFO_HEADER_BYTES + entryCount * PSP_SFO_INDEX_ENTRY_BYTES;
  if (
    keyTableStart < indexEnd ||
    keyTableStart > bytes.length ||
    dataTableStart < keyTableStart ||
    dataTableStart > bytes.length
  )
    return {
      paramSfo: null,
      limitations: [
        `PARAM.SFO table offsets (key_table_start=${String(keyTableStart)}, data_table_start=${String(dataTableStart)}) are inconsistent with ${String(entryCount)} entries in ${String(bytes.length)} bytes; metadata was not decoded.`,
      ],
    };

  // Only a table that fits the buffer reaches the entry allowance.
  if (entryCount > PSP_PBP_MAX_PARAM_SFO_ENTRIES)
    throw decodeLimit(
      PSP_PBP_FORMAT,
      `PSP PBP PARAM.SFO declares ${String(entryCount)} entries. The fixed ceiling is ${String(PSP_PBP_MAX_PARAM_SFO_ENTRIES)} entries. This release has no runtime override.`,
      {
        name: PSP_PBP_PARAM_SFO_ENTRIES_LIMIT,
        maximum: PSP_PBP_MAX_PARAM_SFO_ENTRIES,
        required: entryCount,
      },
      { offset: 16, field: "param_sfo.entry_count" },
    );

  const entries: PspPbpParamSfoEntry[] = [];
  const limitations: string[] = [];
  let decodedBytes = 0;

  for (let index = 0; index < entryCount; index += 1) {
    const entryOffset =
      PSP_SFO_HEADER_BYTES + index * PSP_SFO_INDEX_ENTRY_BYTES;
    // Count decoded output before creating it: entries may repeat one range.
    const charge = (bytesToDecode: number): void => {
      decodedBytes += bytesToDecode;
      if (decodedBytes > PSP_PBP_MAX_PARAM_SFO_DECODED_BYTES)
        throw decodeLimit(
          PSP_PBP_FORMAT,
          `PSP PBP PARAM.SFO decodes to more than ${String(PSP_PBP_MAX_PARAM_SFO_DECODED_BYTES)} metadata bytes (512 KiB) by entry ${String(index)}. Entries may repeat key or data ranges. This release has no runtime override.`,
          {
            name: PSP_PBP_PARAM_SFO_DECODED_BYTES_LIMIT,
            maximum: PSP_PBP_MAX_PARAM_SFO_DECODED_BYTES,
            required: decodedBytes,
          },
          { offset: entryOffset, field: `param_sfo.entries[${String(index)}]` },
        );
    };
    const keyOffset = reader.u16(entryOffset);
    const dataFormat = reader.u16(entryOffset + 2);
    const dataLen = reader.u32(entryOffset + 4);
    const dataMaxLen = reader.u32(entryOffset + 8);
    const dataOffset = reader.u32(entryOffset + 12);

    const keyStart = keyTableStart + keyOffset;
    if (keyStart >= dataTableStart)
      return {
        paramSfo: null,
        limitations: [
          `PARAM.SFO entry ${String(index)} key offset ${String(keyOffset)} lies outside the key table; metadata was not decoded.`,
        ],
      };
    let keyEnd = keyStart;
    while (keyEnd < dataTableStart && bytes[keyEnd] !== 0) keyEnd += 1;
    if (keyEnd >= dataTableStart)
      return {
        paramSfo: null,
        limitations: [
          `PARAM.SFO entry ${String(index)} key is not NUL-terminated before the data table; metadata was not decoded.`,
        ],
      };
    charge(keyEnd - keyStart);
    const key = decodeStrictUtf8(bytes.subarray(keyStart, keyEnd));
    if (key === undefined)
      return {
        paramSfo: null,
        limitations: [
          `PARAM.SFO entry ${String(index)} key is not valid UTF-8; metadata was not decoded.`,
        ],
      };

    const dataStart = dataTableStart + dataOffset;
    if (
      dataLen > dataMaxLen ||
      dataStart > bytes.length ||
      dataMaxLen > bytes.length - dataStart
    )
      return {
        paramSfo: null,
        limitations: [
          `PARAM.SFO entry "${key}" data range (offset ${String(dataOffset)}, len ${String(dataLen)}, max ${String(dataMaxLen)}) leaves the ${String(bytes.length)}-byte table; metadata was not decoded.`,
        ],
      };

    const rawSlice = bytes.subarray(dataStart, dataStart + dataLen);
    if (dataFormat === SFO_FORMAT_UTF8) {
      if (!rawSlice.includes(0)) {
        charge(2 * rawSlice.length);
        limitations.push(
          `PARAM.SFO UTF-8 entry "${key}" is not NUL-terminated within its ${String(dataLen)}-byte length; raw bytes were preserved as hex.`,
        );
        entries.push({
          key,
          data_format: dataFormat,
          format_kind: "utf8",
          data_len: dataLen,
          data_max_len: dataMaxLen,
          string_value: null,
          uint32_value: null,
          raw_hex: hexBytes(rawSlice),
        });
        continue;
      }
      const terminator = rawSlice.indexOf(0);
      const trailingBytes = rawSlice
        .subarray(terminator + 1)
        .some((byte) => byte !== 0);
      const trimmedEnd = trailingBytes ? 0 : terminator;
      charge(trimmedEnd);
      const decoded = trailingBytes
        ? undefined
        : decodeStrictUtf8(rawSlice.subarray(0, trimmedEnd));
      if (decoded === undefined) {
        // Only the hex fallback is retained; drop the string attempt's charge.
        decodedBytes -= trimmedEnd;
        charge(2 * rawSlice.length);
        limitations.push(
          trailingBytes
            ? `PARAM.SFO UTF-8 entry "${key}" has non-zero bytes after its NUL terminator; raw bytes were preserved as hex.`
            : `PARAM.SFO UTF-8 entry "${key}" contains invalid UTF-8 bytes; raw bytes were preserved as hex.`,
        );
        entries.push({
          key,
          data_format: dataFormat,
          format_kind: "utf8",
          data_len: dataLen,
          data_max_len: dataMaxLen,
          string_value: null,
          uint32_value: null,
          raw_hex: hexBytes(rawSlice),
        });
      } else {
        entries.push({
          key,
          data_format: dataFormat,
          format_kind: "utf8",
          data_len: dataLen,
          data_max_len: dataMaxLen,
          string_value: decoded,
          uint32_value: null,
          raw_hex: null,
        });
      }
    } else if (dataFormat === SFO_FORMAT_BINARY) {
      // 0x0004 is binary data: keep the bytes as hex without text decoding.
      charge(2 * rawSlice.length);
      entries.push({
        key,
        data_format: dataFormat,
        format_kind: "binary",
        data_len: dataLen,
        data_max_len: dataMaxLen,
        string_value: null,
        uint32_value: null,
        raw_hex: hexBytes(rawSlice),
      });
    } else if (dataFormat === SFO_FORMAT_UINT32) {
      if (dataLen === 4) {
        charge(4);
        entries.push({
          key,
          data_format: dataFormat,
          format_kind: "uint32",
          data_len: dataLen,
          data_max_len: dataMaxLen,
          string_value: null,
          uint32_value: reader.u32(dataStart),
          raw_hex: null,
        });
      } else {
        charge(2 * rawSlice.length);
        limitations.push(
          `PARAM.SFO uint32 entry "${key}" has length ${String(dataLen)} instead of 4; raw bytes were preserved as hex.`,
        );
        entries.push({
          key,
          data_format: dataFormat,
          format_kind: "uint32",
          data_len: dataLen,
          data_max_len: dataMaxLen,
          string_value: null,
          uint32_value: null,
          raw_hex: hexBytes(rawSlice),
        });
      }
    } else {
      charge(2 * rawSlice.length);
      limitations.push(
        `PARAM.SFO entry "${key}" uses unknown data format 0x${dataFormat.toString(16).padStart(4, "0")}; raw bytes were preserved as hex.`,
      );
      entries.push({
        key,
        data_format: dataFormat,
        format_kind: "unknown",
        data_len: dataLen,
        data_max_len: dataMaxLen,
        string_value: null,
        uint32_value: null,
        raw_hex: hexBytes(rawSlice),
      });
    }
  }

  // Summary keys must agree across every entry carrying that exact key.
  // Repeats with conflicting values — a decodable entry repeated next to an
  // undecodable hex entry included — leave the summary field unknown instead
  // of silently picking one entry; identical repeats keep the shared value.
  const sameValue = (a: PspPbpParamSfoEntry, b: PspPbpParamSfoEntry): boolean =>
    a.format_kind === b.format_kind &&
    a.string_value === b.string_value &&
    a.uint32_value === b.uint32_value &&
    a.raw_hex === b.raw_hex;

  const summaryField = <T>(
    name: string,
    pick: (entry: PspPbpParamSfoEntry) => T | null,
  ): T | null => {
    const matches = entries.filter((entry) => entry.key === name);
    const first = matches[0];
    if (first === undefined) return null;
    if (
      matches.length > 1 &&
      !matches.every((entry) => sameValue(entry, first))
    ) {
      limitations.push(
        `PARAM.SFO repeats key "${name}" in ${String(matches.length)} entries with conflicting values; the summary field was left unknown and every entry is listed.`,
      );
      return null;
    }
    return pick(first);
  };

  const stringField = (name: string): string | null =>
    summaryField(name, (entry) => entry.string_value);
  const uint32Field = (name: string): number | null =>
    summaryField(name, (entry) => entry.uint32_value);

  return {
    paramSfo: {
      version_raw: versionRaw,
      version_major: versionMajor,
      version_minor: versionMinor,
      key_table_start: keyTableStart,
      data_table_start: dataTableStart,
      entry_count: entryCount,
      title: stringField("TITLE"),
      disc_id: stringField("DISC_ID"),
      category: stringField("CATEGORY"),
      app_ver: stringField("APP_VER"),
      psp_system_ver: stringField("PSP_SYSTEM_VER"),
      bootable: uint32Field("BOOTABLE"),
      parental_level: uint32Field("PARENTAL_LEVEL"),
      entries,
    },
    limitations,
  };
};

/** Leading-magic observation of the DATA.PSP payload. */
export interface ObservedDataPsp {
  readonly kind: PspPbpMetadata["data_psp_kind"];
  readonly encrypted: boolean;
  readonly magicHex: string | null;
  readonly limitations: readonly string[];
}

/**
 * Classify `DATA.PSP` from its leading 4 bytes without decrypting or executing
 * anything. `\x7fELF` is unencrypted ELF; `~PSP` is an encrypted PRX payload.
 */
export const observeDataPspPrefix = (
  prefix: Uint8Array | undefined,
): ObservedDataPsp => {
  if (prefix === undefined || prefix.length === 0)
    return { kind: "empty", encrypted: false, magicHex: null, limitations: [] };
  const sample = prefix.subarray(0, Math.min(4, prefix.length));
  const magicHex = hexBytes(sample);
  if (
    sample.length === 4 &&
    sample[0] === 0x7f &&
    sample[1] === 0x45 &&
    sample[2] === 0x4c &&
    sample[3] === 0x46
  )
    return { kind: "elf", encrypted: false, magicHex, limitations: [] };
  if (
    sample.length === 4 &&
    sample[0] === 0x7e &&
    sample[1] === 0x50 &&
    sample[2] === 0x53 &&
    sample[3] === 0x50
  )
    return {
      kind: "encrypted-prx",
      encrypted: true,
      magicHex,
      limitations: [
        "DATA.PSP carries the ~PSP encrypted PRX header; REA lists its stored byte range and does not decrypt it.",
      ],
    };
  return { kind: "unknown", encrypted: false, magicHex, limitations: [] };
};

/** One non-empty in-bounds PBP section prepared for positional listing. */
export interface PspPbpRegion {
  readonly path: PspPbpSlot;
  readonly offset: number;
  readonly length: number;
  readonly encrypted: boolean;
  readonly metadata: PspPbpEntryMetadata;
}

/** Complete container metadata, limitations and listed non-empty regions. */
export interface PspPbpContainer {
  readonly metadata: PspPbpMetadata;
  readonly limitations: readonly string[];
  readonly regions: readonly PspPbpRegion[];
}

/**
 * Combine validated PBP header facts, optional `PARAM.SFO` bytes, and optional
 * leading `DATA.PSP` bytes into one inventory representation.
 */
export const buildPspPbpContainer = (
  header: PspPbpHeader,
  paramSfoBytes: Uint8Array | undefined,
  dataPspPrefix: Uint8Array | undefined,
): PspPbpContainer => {
  const limitations: string[] = [...header.limitations];
  const sfoResult: DecodedParamSfo =
    paramSfoBytes === undefined || paramSfoBytes.length === 0
      ? { paramSfo: null, limitations: [] }
      : parseParamSfo(paramSfoBytes);
  limitations.push(...sfoResult.limitations);

  const dataPspSlot = header.slots.find((slot) => slot.slot === "DATA.PSP");
  const dataPsp: ObservedDataPsp =
    dataPspSlot !== undefined &&
    dataPspSlot.length > 0 &&
    (dataPspPrefix === undefined || dataPspPrefix.length === 0)
      ? {
          kind: "unknown",
          encrypted: false,
          magicHex: null,
          limitations: [
            `DATA.PSP declares ${String(dataPspSlot.length)} bytes at offset ${String(dataPspSlot.offset)} but no leading bytes were readable; its payload kind is unknown.`,
          ],
        }
      : observeDataPspPrefix(dataPspPrefix);
  limitations.push(...dataPsp.limitations);

  const regions: PspPbpRegion[] = [];
  for (const slot of header.slots) {
    if (!slot.inBounds || slot.length === 0) continue;
    regions.push({
      path: slot.slot,
      offset: slot.offset,
      length: slot.length,
      encrypted: slot.slot === "DATA.PSP" && dataPsp.encrypted,
      metadata: {
        kind: "psp-pbp-entry",
        slot: slot.slot,
        slot_index: slot.slotIndex,
        offset: slot.offset,
        length: slot.length,
      },
    });
  }

  const metadata = {
    kind: "psp-pbp",
    version_raw: header.versionRaw,
    version_major: header.versionMajor,
    version_minor: header.versionMinor,
    file_bytes: header.fileBytes,
    header_gap_bytes: header.headerGapBytes,
    slots: header.slots.map((slot) => ({
      slot: slot.slot,
      slot_index: slot.slotIndex,
      offset: slot.offset,
      length: slot.length,
    })),
    param_sfo: sfoResult.paramSfo,
    data_psp_kind: dataPsp.kind,
    data_psp_encrypted: dataPsp.encrypted,
    data_psp_magic_hex: dataPsp.magicHex,
  } satisfies PspPbpMetadata;

  return { metadata, limitations, regions };
};

/** Exact byte read the PBP read sequence requests from its carrier. */
export type PspPbpReadRange = (
  offset: number,
  length: number,
) => Promise<Uint8Array>;

/**
 * Read a PBP container through `read`: the 40-byte header, then `PARAM.SFO`
 * once its byte allowance admits the slot, then at most 4 leading `DATA.PSP`
 * bytes for the payload magic. Nothing else is read, and `~PSP` payloads are
 * never read past their magic.
 */
export const readPspPbpContainer = async (
  fileSize: number,
  read: PspPbpReadRange,
): Promise<PspPbpContainer> => {
  const header = parsePspPbpHeader(
    await read(0, Math.min(PSP_PBP_HEADER_BYTES, fileSize)),
    fileSize,
  );

  const paramSfoSlot = header.slots[0]!;
  checkParamSfoByteLimit(paramSfoSlot);
  const paramSfoBytes =
    paramSfoSlot.inBounds && paramSfoSlot.length > 0
      ? await read(paramSfoSlot.offset, paramSfoSlot.length)
      : undefined;

  const dataPspSlot = header.slots[6]!;
  const dataPspAvailable =
    dataPspSlot.offset < fileSize
      ? Math.min(4, dataPspSlot.length, fileSize - dataPspSlot.offset)
      : 0;
  const dataPspPrefix =
    dataPspAvailable > 0
      ? await read(dataPspSlot.offset, dataPspAvailable)
      : undefined;

  return buildPspPbpContainer(header, paramSfoBytes, dataPspPrefix);
};
