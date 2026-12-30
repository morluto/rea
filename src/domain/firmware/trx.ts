import { BinaryReader } from "../binaryContainer.js";
import {
  malformedInput,
  truncatedInput,
  unrecognizedInput,
  unsupportedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";

export const TRX_MAGIC = 0x30524448;
export const TRX_CRC_START = 12;
export const TRX_V1_HEADER_BYTES = 28;
export const TRX_V2_HEADER_BYTES = 32;
const TRX_FIXED_FIELD_BYTES = 16;

export const TRX_INVENTORY_SCOPE =
  'TRX inventory reads the little-endian "HDR0" header (version 1 or 2), checks its CRC-32 over bytes 12 to the declared length, and exposes each partition the nonzero offsets declare as stored bytes. Partition contents (often an LZMA loader, a compressed kernel and a root filesystem) are not decompressed, mounted or executed; flag bits are reported raw.';

export type TrxVersion = 1 | 2;

export interface TrxPartition {
  readonly slot: number;
  readonly offset: number;
  readonly size: number;
}

export type TrxHeaderSize =
  | typeof TRX_V1_HEADER_BYTES
  | typeof TRX_V2_HEADER_BYTES;

export interface TrxLayout {
  readonly version: TrxVersion;
  readonly headerSize: TrxHeaderSize;
  readonly declaredLength: number;
  readonly headerCrc32: number;
  readonly flags: number;
  readonly offsets: readonly number[];
  readonly partitions: readonly TrxPartition[];
}

export type TrxParseError =
  | ParseFailureError<"unrecognized">
  | ParseFailureError<"malformed">
  | ParseFailureError<"truncated">
  | ParseFailureError<"unsupported">;

const FORMAT = "trx";

const hasMagic = (prefix: Uint8Array): boolean =>
  prefix.length >= 4 &&
  prefix[0] === 0x48 &&
  prefix[1] === 0x44 &&
  prefix[2] === 0x52 &&
  prefix[3] === 0x30;

const versionOf = (prefix: Uint8Array): number =>
  BinaryReader.fromView(prefix, true, FORMAT).u16(14);

export const hasTrxHeaderPrefix = (prefix: Uint8Array): boolean => {
  if (prefix.length < TRX_FIXED_FIELD_BYTES || !hasMagic(prefix)) return false;
  const version = versionOf(prefix);
  return version === 1 || version === 2;
};

export const trxStoredCrc32 = (standardCrc32: number): number =>
  ~standardCrc32 >>> 0;

export const TRX_V2_BIN_HEADER_BYTES = 32;
const TRX_V2_BIN_HEADER_FLAGS_OFFSET = 22;
const TRX_V2_BIN_HEADER_FLAGS_BYTES = 8;

export interface TrxByteRange {
  readonly start: number;
  readonly end: number;
}

export const trxV2BinHeaderFlagBytes = (
  layout: TrxLayout,
  fileSize: number,
): TrxByteRange | undefined => {
  const binHeader = layout.offsets[3] ?? 0;
  if (
    layout.version !== 2 ||
    binHeader === 0 ||
    fileSize - binHeader < TRX_V2_BIN_HEADER_BYTES
  )
    return undefined;
  const start = binHeader + TRX_V2_BIN_HEADER_FLAGS_OFFSET;
  const end = Math.min(
    start + TRX_V2_BIN_HEADER_FLAGS_BYTES,
    layout.declaredLength,
  );
  return start < end ? { start, end } : undefined;
};

const headerSizeOf = (version: TrxVersion): TrxHeaderSize =>
  version === 1 ? TRX_V1_HEADER_BYTES : TRX_V2_HEADER_BYTES;

export const parseTrxLayout = (
  prefix: Uint8Array,
  fileSize: number,
): Result<TrxLayout, TrxParseError> => {
  if (!hasMagic(prefix))
    return err(
      unrecognizedInput(FORMAT, 'TRX magic "HDR0" is absent at byte offset 0', {
        offset: 0,
        field: "magic",
      }),
    );
  if (prefix.length < TRX_FIXED_FIELD_BYTES)
    return err(truncatedHeader(prefix.length, TRX_FIXED_FIELD_BYTES));
  const rawVersion = versionOf(prefix);
  if (rawVersion !== 1 && rawVersion !== 2)
    return err(
      unsupportedInput(
        FORMAT,
        `byte offset 14: TRX version ${String(rawVersion)} is not supported; only versions 1 and 2 are read`,
        { offset: 14, field: "flag_version" },
      ),
    );
  const version: TrxVersion = rawVersion;
  const headerSize = headerSizeOf(version);
  if (prefix.length < headerSize)
    return err(truncatedHeader(prefix.length, headerSize));
  const reader = new BinaryReader(
    Buffer.from(prefix.buffer, prefix.byteOffset, headerSize),
    true,
    FORMAT,
  );
  const declaredLength = reader.u32(4);
  if (declaredLength < headerSize)
    return err(
      malformedInput(
        FORMAT,
        `byte offset 4: TRX len ${String(declaredLength)} is smaller than the ${String(headerSize)}-byte version ${String(version)} header`,
        { offset: 4, field: "len" },
      ),
    );
  if (fileSize < declaredLength)
    return err(
      truncatedInput(
        FORMAT,
        `TRX image is truncated: len declares ${String(declaredLength)} bytes, but the file holds ${String(fileSize)}`,
        {
          offset: 4,
          field: "len",
          extent: { availableBytes: fileSize, requiredBytes: declaredLength },
        },
      ),
    );
  const offsets = Array.from({ length: (headerSize - 16) / 4 }, (_, slot) =>
    reader.u32(16 + slot * 4),
  );
  const starts: { readonly slot: number; readonly offset: number }[] = [];
  for (const [slot, offset] of offsets.entries()) {
    if (offset === 0) continue;
    const field = `offsets[${String(slot)}]`;
    const at = { offset: 16 + slot * 4, field };
    if (offset < headerSize)
      return err(
        malformedInput(
          FORMAT,
          `byte offset ${String(at.offset)}: TRX ${field} ${String(offset)} points inside the ${String(headerSize)}-byte header`,
          at,
        ),
      );
    if (offset >= declaredLength)
      return err(
        malformedInput(
          FORMAT,
          `byte offset ${String(at.offset)}: TRX ${field} ${String(offset)} is not inside the ${String(declaredLength)}-byte image`,
          at,
        ),
      );
    const previous = starts.at(-1);
    if (previous !== undefined && offset <= previous.offset)
      return err(
        malformedInput(
          FORMAT,
          `byte offset ${String(at.offset)}: TRX ${field} ${String(offset)} does not follow offsets[${String(previous.slot)}] ${String(previous.offset)}`,
          at,
        ),
      );
    starts.push({ slot, offset });
  }
  const partitions = starts.map(({ slot, offset }, index) => ({
    slot,
    offset,
    size: (starts[index + 1]?.offset ?? declaredLength) - offset,
  }));
  return ok({
    version,
    headerSize,
    declaredLength,
    headerCrc32: reader.u32(8),
    flags: reader.u16(12),
    offsets,
    partitions,
  });
};

const truncatedHeader = (
  available: number,
  required: number,
): ParseFailureError<"truncated"> =>
  truncatedInput(
    FORMAT,
    `TRX header is truncated: ${String(available)} bytes, expected ${String(required)}`,
    {
      offset: 0,
      field: "trx_header",
      extent: { availableBytes: available, requiredBytes: required },
    },
  );
