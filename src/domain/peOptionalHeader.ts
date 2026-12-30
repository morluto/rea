import {
  BinaryFormatFailure,
  BinaryReader,
  bufferView,
} from "./binaryContainer.js";
import { err, ok, type Result } from "./result.js";

export const PE_SIZE_OF_HEADERS_OFFSET = 60;

export const PE_MAX_DATA_DIRECTORIES = 16;

const PE_LOADER_OPTIONAL_HEADER_BYTES = 112 + PE_MAX_DATA_DIRECTORIES * 8;

export const requirePeOptionalHeaderExtent = (
  fileSize: number,
  offset: number,
  requiredBytes: number,
): number => {
  const availableBytes = Math.max(0, fileSize - offset);
  if (availableBytes < requiredBytes)
    throw new BinaryFormatFailure(
      "truncated",
      `PE optional header is truncated: ${String(availableBytes)} bytes available, ${String(requiredBytes)} required`,
      {
        format: "pe",
        offset,
        field: "pe.optional-header",
        extent: { availableBytes, requiredBytes },
      },
    );
  return availableBytes;
};

export const peOptionalHeaderReadBytes = (
  sizeOfOptionalHeader: number,
  available: number,
): number =>
  Math.max(
    0,
    Math.min(
      available,
      Math.max(sizeOfOptionalHeader, PE_LOADER_OPTIONAL_HEADER_BYTES),
    ),
  );

export interface PeDataDirectory {
  readonly address: number;
  readonly size: number;
  readonly offset: number;
}

export interface PeOptionalHeaderIdentity {
  readonly magic: 0x10b | 0x20b;
  readonly bits: 32 | 64;
  readonly format: "pe32" | "pe32-plus";
}

export interface PeOptionalHeaderFixedFields extends PeOptionalHeaderIdentity {
  readonly entryPointRva: number;
  readonly imageBase: bigint;
  readonly sectionAlignment: number;
  readonly fileAlignment: number;
  readonly sizeOfImage: number;
  readonly sizeOfHeaders: number;
  readonly subsystem: number | null;
  readonly dllCharacteristics: number | null;
  readonly directoryOffset: number;
  readonly directoryCountOffset: number;
}

export interface PeOptionalHeaderStructure extends Omit<
  PeOptionalHeaderFixedFields,
  "dllCharacteristics" | "subsystem"
> {
  readonly subsystem: number;
  readonly dllCharacteristics: number;
  readonly directoryCount: number;
  readonly declaredDirectoryCount: number;
  readonly dataDirectories: readonly PeDataDirectory[];
}

export interface PeOptionalHeaderFailure {
  readonly kind: "malformed" | "unsupported";
  readonly reason:
    | "truncated-magic"
    | "unsupported-magic"
    | "truncated-fixed-fields"
    | "truncated-directory-table";
  readonly message: string;
}

const truncatedHeader = (
  reason: "truncated-magic" | "truncated-fixed-fields",
) =>
  err({
    kind: "malformed" as const,
    reason,
    message: "truncated PE optional header",
  });

const optionalHeaderReader = (bytes: Uint8Array): BinaryReader =>
  new BinaryReader(bufferView(bytes), true, "pe");

export const readPeOptionalHeaderIdentity = (
  bytes: Uint8Array,
): Result<PeOptionalHeaderIdentity, PeOptionalHeaderFailure> =>
  readIdentity(optionalHeaderReader(bytes));

const readIdentity = (
  reader: BinaryReader,
): Result<PeOptionalHeaderIdentity, PeOptionalHeaderFailure> => {
  if (reader.bytes.length < 2) return truncatedHeader("truncated-magic");
  const magic = reader.u16(0);
  if (magic !== 0x10b && magic !== 0x20b)
    return err({
      kind: "unsupported",
      reason: "unsupported-magic",
      message: "Only PE32 and PE32+ image optional headers are supported",
    });
  const bits = magic === 0x20b ? 64 : 32;
  return ok({ magic, bits, format: bits === 64 ? "pe32-plus" : "pe32" });
};

export const readPeOptionalHeaderFixedFields = (
  bytes: Uint8Array,
): Result<PeOptionalHeaderFixedFields, PeOptionalHeaderFailure> =>
  readFixedFields(optionalHeaderReader(bytes));

const readFixedFields = (
  reader: BinaryReader,
): Result<PeOptionalHeaderFixedFields, PeOptionalHeaderFailure> => {
  const identity = readIdentity(reader);
  if (!identity.ok) return identity;
  const { bits } = identity.value;
  const directoryOffset = bits === 64 ? 112 : 96;
  if (reader.bytes.length < PE_SIZE_OF_HEADERS_OFFSET + 4)
    return truncatedHeader("truncated-fixed-fields");
  return ok({
    ...identity.value,
    entryPointRva: reader.u32(16),
    imageBase: reader.word(bits === 64 ? 24 : 28, bits),
    sectionAlignment: reader.u32(32),
    fileAlignment: reader.u32(36),
    sizeOfImage: reader.u32(56),
    sizeOfHeaders: reader.u32(PE_SIZE_OF_HEADERS_OFFSET),
    subsystem: reader.bytes.length >= 70 ? reader.u16(68) : null,
    dllCharacteristics: reader.bytes.length >= 72 ? reader.u16(70) : null,
    directoryOffset,
    directoryCountOffset: directoryOffset - 4,
  });
};

const readDirectory = (
  reader: BinaryReader,
  offset: number,
): PeDataDirectory => ({
  address: reader.u32(offset),
  size: reader.u32(offset + 4),
  offset,
});

export type PeOptionalHeaderDirectoryObservation =
  | { readonly state: "count-unavailable" }
  | { readonly state: "absent"; readonly count: number }
  | { readonly state: "truncated"; readonly count: number }
  | {
      readonly state: "present";
      readonly count: number;
      readonly directory: PeDataDirectory;
    };

export const readPeOptionalHeaderDirectory = (
  bytes: Uint8Array,
  fixed: PeOptionalHeaderFixedFields,
  index: number,
): PeOptionalHeaderDirectoryObservation => {
  if (bytes.byteLength < fixed.directoryOffset)
    return { state: "count-unavailable" };
  const reader = optionalHeaderReader(bytes);
  const count = Math.min(
    reader.u32(fixed.directoryCountOffset),
    PE_MAX_DATA_DIRECTORIES,
  );
  if (index >= count) return { state: "absent", count };
  const offset = fixed.directoryOffset + index * 8;
  if (offset > bytes.byteLength - 8) return { state: "truncated", count };
  return {
    state: "present",
    count,
    directory: readDirectory(reader, offset),
  };
};

export const readPeOptionalHeaderStructure = (
  bytes: Uint8Array,
): Result<PeOptionalHeaderStructure, PeOptionalHeaderFailure> => {
  const reader = optionalHeaderReader(bytes);
  const parsed = readFixedFields(reader);
  if (!parsed.ok) return parsed;
  const fixed = parsed.value;
  if (bytes.byteLength < fixed.directoryOffset)
    return truncatedHeader("truncated-fixed-fields");
  const declaredDirectoryCount = reader.u32(fixed.directoryCountOffset);
  const directoryCount = Math.min(
    declaredDirectoryCount,
    PE_MAX_DATA_DIRECTORIES,
  );
  if (
    directoryCount > Math.floor((bytes.byteLength - fixed.directoryOffset) / 8)
  )
    return err({
      kind: "malformed",
      reason: "truncated-directory-table",
      message: "truncated PE data-directory table",
    });
  const dataDirectories = Array.from({ length: directoryCount }, (_, index) =>
    readDirectory(reader, fixed.directoryOffset + index * 8),
  );
  const subsystem = fixed.subsystem;
  const dllCharacteristics = fixed.dllCharacteristics;
  if (subsystem === null || dllCharacteristics === null)
    return truncatedHeader("truncated-fixed-fields");
  return ok({
    ...fixed,
    subsystem,
    dllCharacteristics,
    directoryCount,
    declaredDirectoryCount,
    dataDirectories,
  });
};
