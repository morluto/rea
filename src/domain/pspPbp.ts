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

export const PSP_PBP_FORMAT = "psp-pbp" as const;

export const PSP_PBP_HEADER_BYTES = 40;
export const PSP_SFO_HEADER_BYTES = 20;
const PSP_SFO_INDEX_ENTRY_BYTES = 16;

export const PSP_PBP_MAX_PARAM_SFO_BYTES = 256 * 1024;
export const PSP_PBP_PARAM_SFO_BYTES_LIMIT = "psp_pbp.param_sfo_bytes";

export const PSP_PBP_MAX_PARAM_SFO_ENTRIES = 256;
export const PSP_PBP_PARAM_SFO_ENTRIES_LIMIT = "psp_pbp.param_sfo_entries";

export const PSP_PBP_MAX_PARAM_SFO_DECODED_BYTES =
  2 * PSP_PBP_MAX_PARAM_SFO_BYTES;
export const PSP_PBP_PARAM_SFO_DECODED_BYTES_LIMIT =
  "psp_pbp.param_sfo_decoded_bytes";

const SFO_FORMAT_BINARY = 0x0004;
const SFO_FORMAT_UTF8 = 0x0204;
const SFO_FORMAT_UINT32 = 0x0404;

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

export interface PspPbpParsedSlot {
  readonly slot: PspPbpSlot;
  readonly slotIndex: number;
  readonly offset: number;
  readonly length: number;
  readonly inBounds: boolean;
}

export interface PspPbpHeader {
  readonly versionRaw: number;
  readonly versionMajor: number;
  readonly versionMinor: number;
  readonly fileBytes: number;
  readonly headerGapBytes: number;
  readonly slots: readonly PspPbpParsedSlot[];
  readonly limitations: readonly string[];
}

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

export interface DecodedParamSfo {
  readonly paramSfo: PspPbpParamSfo | null;
  readonly limitations: readonly string[];
}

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

export interface ObservedDataPsp {
  readonly kind: PspPbpMetadata["data_psp_kind"];
  readonly encrypted: boolean;
  readonly magicHex: string | null;
  readonly limitations: readonly string[];
}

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

export interface PspPbpRegion {
  readonly path: PspPbpSlot;
  readonly offset: number;
  readonly length: number;
  readonly encrypted: boolean;
  readonly metadata: PspPbpEntryMetadata;
}

export interface PspPbpContainer {
  readonly metadata: PspPbpMetadata;
  readonly limitations: readonly string[];
  readonly regions: readonly PspPbpRegion[];
}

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

export type PspPbpReadRange = (
  offset: number,
  length: number,
) => Promise<Uint8Array>;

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
