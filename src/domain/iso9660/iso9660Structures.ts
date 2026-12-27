import { BinaryReader } from "../binaryContainer.js";
import {
  DEFAULT_ISO9660_READER_LIMITS,
  type ArtifactReaderLimitParameter,
} from "../artifactReaderLimits.js";
import {
  createIso9660RecordingDateReader,
  decodeIso9660RecordDate,
} from "./iso9660Dates.js";
import type { Result } from "../result.js";
import {
  captureParseFailure,
  decodeLimit,
  malformedInput,
  truncatedInput,
  unsupportedInput,
  type LimitRef,
  type ParseFailureError,
} from "../parseFailure.js";

/**
 * ISO 9660 (ECMA-119) directory records and the bounds shared with the
 * volume descriptor parser. Both-endian fields are decoded from both halves
 * and must agree, except a directory record's data length, whose
 * little-endian half is used and whose disagreeing big-endian copy is kept.
 * System Use bytes remain available to the selected tree's name reader.
 */
export const ISO9660_FORMAT = "iso9660";
export const ISO9660_SECTOR_BYTES = 2048;
const ISO9660_ZERO_SECTOR = Buffer.alloc(ISO9660_SECTOR_BYTES);
export const ISO9660_DESCRIPTOR_OFFSET = 16 * ISO9660_SECTOR_BYTES;
export const ISO9660_SIGNATURE_BYTES = 6;
export const ISO9660_RECOGNITION_BYTES =
  ISO9660_DESCRIPTOR_OFFSET + ISO9660_SIGNATURE_BYTES;
export const ISO9660_MINIMUM_IMAGE_BYTES =
  ISO9660_DESCRIPTOR_OFFSET + ISO9660_SECTOR_BYTES;

export const ISO9660_STANDARD_IDENTIFIER = Buffer.from("CD001", "latin1");
export const ISO9660_DIRECTORY_RECORD_HEADER_BYTES = 33;

export const ISO9660_FLAG_DIRECTORY = 0x02;
export const ISO9660_FLAG_MULTI_EXTENT = 0x80;

type Iso9660LimitSpec = LimitRef & {
  readonly parameter: ArtifactReaderLimitParameter;
  readonly maximum: number;
  readonly unit: "bytes" | "count";
};

const limitSpec = (
  field: keyof typeof DEFAULT_ISO9660_READER_LIMITS,
  name: string,
  unit: Iso9660LimitSpec["unit"],
): Iso9660LimitSpec => ({
  name,
  parameter: `artifact_limits.iso9660.${field}`,
  maximum: DEFAULT_ISO9660_READER_LIMITS[field],
  unit,
});

export const ISO9660_LIMITS = {
  descriptors: limitSpec(
    "descriptor_count",
    "ISO 9660 volume descriptor count",
    "count",
  ),
  depth: limitSpec("directory_depth", "ISO 9660 directory depth", "count"),
  records: limitSpec(
    "record_count",
    "ISO 9660 directory record count",
    "count",
  ),
  directoryBytes: limitSpec(
    "directory_bytes",
    "ISO 9660 directory extent bytes",
    "bytes",
  ),
  pathBytes: limitSpec("path_bytes", "ISO 9660 expanded path bytes", "bytes"),
} as const;

/**
 * Whether the bytes at {@link ISO9660_DESCRIPTOR_OFFSET} open a volume
 * descriptor. Recognition routes on the standard identifier alone; the
 * descriptor parser owns version support, so an unsupported version is
 * diagnosed the same way whichever descriptor comes first.
 */
export const hasIso9660Signature = (descriptor: Uint8Array): boolean =>
  descriptor.length >= ISO9660_SIGNATURE_BYTES &&
  Buffer.from(descriptor.subarray(1, 6)).equals(ISO9660_STANDARD_IDENTIFIER);

export interface Iso9660DirectoryRecord {
  readonly offset: number;
  readonly extendedAttributeLength: number;
  readonly extentLocation: number;
  readonly dataLength: number;
  readonly dataLengthBigEndian: number | null;
  readonly recordingDate: string | null;
  readonly flags: number;
  readonly fileUnitSize: number;
  readonly interleaveGapSize: number;
  readonly volumeSequenceNumber: number;
  readonly identifier: Buffer;
  readonly systemUse?: Buffer;
}

export type Iso9660ExtentLayout = "contiguous" | "fragmented" | "interleaved";

export interface Iso9660Extent {
  readonly recordOffset: number;
  readonly location: number;
  readonly extendedAttributeLength: number;
  readonly dataLength: number;
  readonly dataOffset: number;
  readonly fileUnitSize: number;
  readonly interleaveGapSize: number;
  readonly leadingRunBytes: number;
}

export const iso9660Malformed = (
  detail: string,
  offset: number,
  field: string,
): ParseFailureError<"malformed"> =>
  malformedInput(ISO9660_FORMAT, `ISO 9660 image is malformed: ${detail}`, {
    offset,
    field,
  });

export const iso9660LimitFailure = (
  limit: Iso9660LimitSpec,
  required: number,
  maximum = limit.maximum,
): ParseFailureError<"limit"> =>
  decodeLimit(
    ISO9660_FORMAT,
    `ISO 9660 image exceeds the ${limit.name} allowance of ${String(maximum)} ${limit.unit}`,
    { name: limit.name, maximum, required },
  );

export const bothEndianHalves = (
  bytes: Buffer,
  at: number,
  width: 2 | 4,
): { readonly value: number; readonly copy: number } => {
  const little = new BinaryReader(bytes, true, ISO9660_FORMAT);
  const big = new BinaryReader(bytes, false, ISO9660_FORMAT);
  return width === 4
    ? { value: little.u32(at), copy: big.u32(at + width) }
    : { value: little.u16(at), copy: big.u16(at + width) };
};

export const iso9660HalvesDisagree = (
  offset: number,
  field: string,
): ParseFailureError<"malformed"> =>
  iso9660Malformed(`both-endian ${field} halves disagree`, offset, field);

const readBothEndian = (
  bytes: Buffer,
  at: number,
  width: 2 | 4,
  base: number,
  field: string,
): number => {
  const { value, copy } = bothEndianHalves(bytes, at, width);
  if (value !== copy) throw iso9660HalvesDisagree(base + at, field);
  return value;
};

export const readBothEndian32 = (
  bytes: Buffer,
  at: number,
  base: number,
  field: string,
): number => readBothEndian(bytes, at, 4, base, field);

export const readBothEndian16 = (
  bytes: Buffer,
  at: number,
  base: number,
  field: string,
): number => readBothEndian(bytes, at, 2, base, field);

export const iso9660DirectoryRecordAt = (
  bytes: Buffer,
  at: number,
  base: number,
  limit: number,
  options?: {
    readonly extent?: number;
    readonly identifierLength?: number;
    readonly recordingDateAt?: (at: number) => string | null;
  },
): Iso9660DirectoryRecord => {
  const length = options?.extent ?? bytes[at] ?? 0;
  if (length < ISO9660_DIRECTORY_RECORD_HEADER_BYTES + 1)
    throw iso9660Malformed(
      `directory record length ${String(length)} is shorter than its fixed fields`,
      base + at,
      "length",
    );
  if (at + length > limit)
    throw iso9660Malformed(
      "directory record crosses a sector boundary",
      base + at,
      "length",
    );
  const identifierLength = options?.identifierLength ?? bytes[at + 32] ?? 0;
  const padded = identifierLength % 2 === 0;
  const identifierEnd =
    at + ISO9660_DIRECTORY_RECORD_HEADER_BYTES + identifierLength;
  if (identifierLength === 0 || identifierEnd + (padded ? 1 : 0) > at + length)
    throw iso9660Malformed(
      `directory record identifier length ${String(identifierLength)} does not fit its record`,
      base + at + 32,
      "identifier_length",
    );
  if (length % 2 !== 0)
    throw iso9660Malformed(
      "directory record length must be even",
      base + at,
      "length",
    );
  const flags = bytes[at + 25] ?? 0;
  if ((flags & 0x60) !== 0)
    throw iso9660Malformed(
      "directory record has reserved file flags set",
      base + at + 25,
      "file_flags",
    );
  if ((flags & ISO9660_FLAG_DIRECTORY) !== 0 && (flags & 0x0c) !== 0)
    throw iso9660Malformed(
      "directory record has an associated-file or record-format flag set",
      base + at + 25,
      "file_flags",
    );
  if (
    (flags & ISO9660_FLAG_DIRECTORY) !== 0 &&
    (flags & ISO9660_FLAG_MULTI_EXTENT) !== 0
  )
    throw iso9660Malformed(
      "a directory record cannot be part of a multi-extent file",
      base + at + 25,
      "file_flags",
    );
  const fileUnitSize = bytes[at + 26] ?? 0;
  const interleaveGapSize = bytes[at + 27] ?? 0;
  if (fileUnitSize === 0 && interleaveGapSize !== 0)
    throw iso9660Malformed(
      `interleave gap size ${String(interleaveGapSize)} is declared without a file unit size`,
      base + at + 27,
      "interleave_gap_size",
    );
  const extendedAttributeLength = bytes[at + 1] ?? 0;
  if (extendedAttributeLength === 0 && (flags & 0x18) !== 0)
    throw iso9660Malformed(
      "record-format and protection flags require an extended attribute record",
      base + at + 25,
      "file_flags",
    );
  if (
    fileUnitSize &&
    extendedAttributeLength &&
    extendedAttributeLength !== fileUnitSize
  )
    throw iso9660Malformed(
      "interleaved extended attributes must occupy the entire first file unit",
      base + at + 1,
      "extended_attribute_length",
    );
  const systemUseStart = identifierEnd + (padded ? 1 : 0);
  const dataLength = bothEndianHalves(bytes, at + 10, 4);
  return {
    offset: base + at,
    extendedAttributeLength,
    extentLocation: readBothEndian32(bytes, at + 2, base, "extent_location"),
    dataLength: dataLength.value,
    dataLengthBigEndian:
      dataLength.copy === dataLength.value ? null : dataLength.copy,
    recordingDate:
      options?.recordingDateAt === undefined
        ? decodeIso9660RecordDate(bytes, at + 18)
        : options.recordingDateAt(at + 18),
    flags,
    fileUnitSize,
    interleaveGapSize,
    volumeSequenceNumber: readBothEndian16(
      bytes,
      at + 28,
      base,
      "volume_sequence_number",
    ),
    ...(systemUseStart < at + length
      ? { systemUse: bytes.subarray(systemUseStart, at + length) }
      : {}),
    identifier: Buffer.from(
      bytes.subarray(at + ISO9660_DIRECTORY_RECORD_HEADER_BYTES, identifierEnd),
    ),
  };
};

export const ISO9660_MANDATORY_RECORDS = 2;

const special = (identifier: Buffer): boolean =>
  identifier.length === 1 && (identifier[0] === 0 || identifier[0] === 1);

const missingMandatoryRecord = (
  index: number,
  offset: number,
): ParseFailureError<"malformed"> =>
  iso9660Malformed(
    `directory extent lacks its ${index === 0 ? "self (.)" : "parent (..)"} record`,
    offset,
    "directory_record",
  );

export type Iso9660DirectoryLink = Pick<
  Iso9660DirectoryRecord,
  "extentLocation" | "dataLength" | "extendedAttributeLength"
>;

export interface Iso9660DirectoryLinks {
  readonly self: Iso9660DirectoryLink;
  readonly parent: Iso9660DirectoryLink;
  readonly parentMayBeSelf?: boolean;
}

const assertMandatoryLink = (
  record: Iso9660DirectoryRecord,
  index: number,
  links: Iso9660DirectoryLinks,
): void => {
  const role = index === 0 ? "self (.)" : "parent (..)";
  const expected =
    index === 0 ||
    (links.parentMayBeSelf === true &&
      record.extentLocation === links.self.extentLocation)
      ? links.self
      : links.parent;
  if (iso9660DirectoryIsInterleaved(record))
    throw iso9660Malformed(
      `the ${role} record declares interleaving for a contiguous directory`,
      record.offset + 26,
      "file_unit_size",
    );
  if (record.extentLocation !== expected.extentLocation)
    throw iso9660Malformed(
      `the ${role} record references block ${String(record.extentLocation)}, not the ${index === 0 ? "directory's own" : "parent directory's"} extent at block ${String(expected.extentLocation)}`,
      record.offset + 2,
      "extent_location",
    );
  if (record.dataLength !== expected.dataLength)
    throw iso9660Malformed(
      `${role} record conflicts with the ${index === 0 ? "directory's" : "parent directory's"} data length`,
      record.offset + 10,
      "data_length",
    );
  if (record.extendedAttributeLength !== expected.extendedAttributeLength)
    throw iso9660Malformed(
      `${role} record conflicts with the ${index === 0 ? "directory's" : "parent directory's"} extended attribute length`,
      record.offset + 1,
      "extended_attribute_length",
    );
};

export type Iso9660DirectoryStep =
  | { readonly kind: "record"; readonly record: Iso9660DirectoryRecord }
  | {
      readonly kind: "padding";
      readonly offset: number;
      readonly length: number;
    };

export function* parseIso9660DirectoryExtent(
  bytes: Buffer,
  base: number,
  charge: () => void,
  volume: Iso9660VolumeSetMember,
  links: Iso9660DirectoryLinks,
): Generator<Iso9660DirectoryStep> {
  const options = { recordingDateAt: createIso9660RecordingDateReader(bytes) };
  let at = 0;
  let index = 0;
  while (at < bytes.length) {
    const sectorEnd = Math.min(
      bytes.length,
      (Math.floor(at / ISO9660_SECTOR_BYTES) + 1) * ISO9660_SECTOR_BYTES,
    );
    const length = bytes[at] ?? 0;
    if (length === 0) {
      if (index < ISO9660_MANDATORY_RECORDS)
        throw missingMandatoryRecord(index, base + at);
      if (
        bytes.compare(ISO9660_ZERO_SECTOR, 0, sectorEnd - at, at, sectorEnd) !==
        0
      ) {
        const discrepancy = bytes
          .subarray(at, sectorEnd)
          .findIndex((byte) => byte !== 0);
        throw iso9660Malformed(
          "nonzero byte in directory sector padding",
          base + at + discrepancy,
          "directory_padding",
        );
      }
      yield { kind: "padding", offset: base + at, length: sectorEnd - at };
      at = sectorEnd;
      continue;
    }
    charge();
    const record = iso9660DirectoryRecordAt(
      bytes,
      at,
      base,
      sectorEnd,
      options,
    );
    if (
      index < ISO9660_MANDATORY_RECORDS &&
      (record.identifier.length !== 1 ||
        record.identifier[0] !== index ||
        (record.flags & ISO9660_FLAG_DIRECTORY) === 0)
    )
      throw missingMandatoryRecord(index, record.offset);
    if (index < ISO9660_MANDATORY_RECORDS)
      assertMandatoryLink(record, index, links);
    if (index >= ISO9660_MANDATORY_RECORDS && special(record.identifier))
      throw iso9660Malformed(
        `identifier 0x0${String(record.identifier[0])} is reserved for the opening . and .. records`,
        record.offset + ISO9660_DIRECTORY_RECORD_HEADER_BYTES,
        "file_identifier",
      );
    assertIso9660Volume(record, volume);
    yield { kind: "record", record };
    index += 1;
    at += length;
  }
  if (index < ISO9660_MANDATORY_RECORDS)
    throw missingMandatoryRecord(index, base + at);
}

export interface Iso9660VolumeSetMember {
  readonly size: number;
  readonly sequence: number;
}

export const assertIso9660Volume = (
  record: Iso9660DirectoryRecord,
  volume: Iso9660VolumeSetMember,
): void => {
  const declared = record.volumeSequenceNumber;
  if (declared === volume.sequence) return;
  const site = { offset: record.offset + 28, field: "volume_sequence_number" };
  if (declared === 0 || declared > volume.size)
    throw iso9660Malformed(
      `directory record volume sequence number ${String(declared)} is outside the volume set of ${String(volume.size)}`,
      site.offset,
      site.field,
    );
  throw unsupportedInput(
    ISO9660_FORMAT,
    `Directory record refers to volume ${String(declared)} of the set, not volume ${String(volume.sequence)}`,
    site,
  );
};

export const extentOf = (
  record: Pick<
    Iso9660DirectoryRecord,
    | "offset"
    | "extentLocation"
    | "extendedAttributeLength"
    | "dataLength"
    | "fileUnitSize"
    | "interleaveGapSize"
  >,
): Iso9660Extent => ({
  recordOffset: record.offset,
  location: record.extentLocation,
  extendedAttributeLength: record.extendedAttributeLength,
  dataLength: record.dataLength,
  dataOffset:
    (record.extentLocation +
      record.extendedAttributeLength +
      (record.extendedAttributeLength > 0 ? record.interleaveGapSize : 0)) *
    ISO9660_SECTOR_BYTES,
  fileUnitSize: record.fileUnitSize,
  interleaveGapSize: record.interleaveGapSize,
  leadingRunBytes:
    record.fileUnitSize === 0
      ? record.dataLength
      : Math.min(record.dataLength, record.fileUnitSize * ISO9660_SECTOR_BYTES),
});

const physicalEnd = (extent: Iso9660Extent): number => {
  if (extent.fileUnitSize === 0 || extent.dataLength === 0)
    return extent.dataOffset + extent.dataLength;
  const unitBytes = extent.fileUnitSize * ISO9660_SECTOR_BYTES;
  const gaps = Math.ceil(extent.dataLength / unitBytes) - 1;
  return (
    extent.dataOffset +
    extent.dataLength +
    gaps * extent.interleaveGapSize * ISO9660_SECTOR_BYTES
  );
};

export const admitIso9660Extent = (
  extent: Iso9660Extent,
  fileSize: number,
  volumeBytes: number,
): Result<void, ParseFailureError> =>
  captureParseFailure(() => {
    if (extent.dataLength === 0 && extent.extendedAttributeLength === 0) return;
    if (extent.dataOffset > volumeBytes)
      throw iso9660Malformed(
        `extent at block ${String(extent.location)} starts past the end of the declared volume`,
        extent.recordOffset + 2,
        "extent_location",
      );
    const end = physicalEnd(extent);
    if (end > volumeBytes)
      throw iso9660Malformed(
        `extent at block ${String(extent.location)} ends past the end of the declared volume`,
        extent.recordOffset + 10,
        "data_length",
      );
    if (extent.dataOffset > fileSize)
      throw truncatedInput(
        ISO9660_FORMAT,
        `ISO 9660 image is truncated before the extent at block ${String(extent.location)}`,
        {
          offset: extent.recordOffset + 2,
          field: "extent_location",
          ...(Number.isSafeInteger(end)
            ? { extent: { availableBytes: fileSize, requiredBytes: end } }
            : {}),
        },
      );
    if (end > fileSize)
      throw truncatedInput(
        ISO9660_FORMAT,
        `ISO 9660 image is truncated: the extent at block ${String(extent.location)} ends past the end of the image`,
        {
          offset: extent.recordOffset + 10,
          field: "data_length",
          ...(Number.isSafeInteger(end)
            ? { extent: { availableBytes: fileSize, requiredBytes: end } }
            : {}),
        },
      );
  });

export const iso9660DirectoryIsInterleaved = (
  record: Pick<Iso9660DirectoryRecord, "fileUnitSize" | "interleaveGapSize">,
): boolean => record.fileUnitSize !== 0 || record.interleaveGapSize !== 0;
