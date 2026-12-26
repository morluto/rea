import { BinaryReader } from "../binaryContainer.js";
import type { PositionalRead } from "../zipPackageFormat.js";
import { ZIP_CENTRAL_HEADER } from "./zipCentralHeader.js";
import {
  ZIP_LOCAL_HEADER_BYTES,
  ZIP_LOCAL_HEADER_SIGNATURE,
  zipLocalDataOffset,
} from "./zipLocalHeader.js";
import {
  ZIP_CLASSIC_DIRECTORY_LIMITS,
  ZIP_EOCD_BYTES,
  ZIP64_END,
  ZIP64_LOCATOR,
  zip64EndRecordBytes,
} from "../zipEndOfCentralDirectory.js";

const SIGNATURE_BYTES = 4;
const DATA_DESCRIPTOR_FLAG = 0x08;
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;
const SIGNATURE_PREFIX = Buffer.from("PK");
const DATA_DESCRIPTOR_BYTES = 16;
const ZIP64_DATA_DESCRIPTOR_BYTES = 24;
const UNSIGNED_DESCRIPTOR_BYTES = DATA_DESCRIPTOR_BYTES - SIGNATURE_BYTES;
const ZIP64_UNSIGNED_DESCRIPTOR_BYTES =
  ZIP64_DATA_DESCRIPTOR_BYTES - SIGNATURE_BYTES;
const DESCRIPTOR_LOOKAHEAD_BYTES =
  ZIP64_DATA_DESCRIPTOR_BYTES + SIGNATURE_BYTES;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const RECORD_SIGNATURES = [
  [0x50, 0x4b, 0x01, 0x02],
  [0x50, 0x4b, 0x03, 0x04],
  [0x50, 0x4b, 0x05, 0x06],
  [0x50, 0x4b, 0x06, 0x06],
] as const;

export type ZipEntryShortfall = {
  readonly detail: string;
  readonly offset: number;
  readonly field: string;
  readonly extent?: {
    readonly availableBytes: number;
    readonly requiredBytes: number;
  };
};

type Position = {
  readonly offset: number;
  readonly available: number;
  readonly fileSize: number;
};

export type ZipEntryScan = {
  readonly maximumEntries: number;
  readonly windowBytes: number;
  readonly checkpoint: () => void;
};

type ZipEntrySource = ZipEntryScan & { readonly read: PositionalRead };

type Step =
  | { readonly next: number; readonly directory: boolean }
  | { readonly shortfall: ZipEntryShortfall | undefined };

const cut = (
  label: string,
  field: string,
  at: Position,
  requiredBytes: number,
): { readonly shortfall: ZipEntryShortfall } => ({
  shortfall: {
    detail: `${label} at offset ${String(at.offset)} needs ${String(requiredBytes)} bytes; ${String(at.available)} remain`,
    offset: at.offset,
    field,
    extent: { availableBytes: at.available, requiredBytes },
  },
});

const startsRecordSignature = (bytes: Uint8Array): boolean =>
  RECORD_SIGNATURES.some((signature) =>
    bytes.every((byte, index) => signature[index] === byte),
  );

const endStep = (header: BinaryReader, at: Position): Step => {
  const required =
    at.available < ZIP_EOCD_BYTES
      ? ZIP_EOCD_BYTES
      : ZIP_EOCD_BYTES + header.u16(20);
  return at.available < required
    ? cut("ZIP EOCD record", "directory", at, required)
    : { shortfall: undefined };
};

const zip64EndStep = (header: BinaryReader, at: Position): Step => {
  const record =
    at.available < ZIP64_END.sizePrefixBytes
      ? ZIP64_END.fixedBytes
      : zip64EndRecordBytes(header, 0);
  if (record === undefined) return { shortfall: undefined };
  const required = record + ZIP64_LOCATOR.bytes + ZIP_EOCD_BYTES;
  return at.available < required && Number.isSafeInteger(required)
    ? cut("ZIP64 end of central directory", "directory", at, required)
    : { shortfall: undefined };
};

const centralStep = (header: BinaryReader, at: Position): Step => {
  const fixed = ZIP_CENTRAL_HEADER.bytes;
  if (at.available < fixed)
    return cut("ZIP central directory header", "directory", at, fixed);
  const next =
    at.offset + fixed + header.u16(28) + header.u16(30) + header.u16(32);
  return next > at.fileSize
    ? cut("ZIP central directory header", "directory", at, next - at.offset)
    : { next, directory: true };
};

const descriptorEnd = (
  window: BinaryReader,
  at: number,
  dataBytes: number,
): { readonly end: number; readonly followed: boolean } | undefined => {
  if (
    at + DATA_DESCRIPTOR_BYTES > window.bytes.length ||
    window.u32(at) !== DATA_DESCRIPTOR_SIGNATURE ||
    window.u32(at + 8) !== dataBytes % 2 ** 32
  )
    return undefined;
  const high = Math.floor(dataBytes / 2 ** 32);
  const ends = [
    ...(high === 0 ? [at + DATA_DESCRIPTOR_BYTES] : []),
    ...(window.u32(at + 12) === high ? [at + ZIP64_DATA_DESCRIPTOR_BYTES] : []),
  ];
  const followed = ends.find((end) =>
    startsRecordSignature(window.bytes.subarray(end, end + SIGNATURE_BYTES)),
  );
  const end = followed ?? ends[0];
  return end === undefined
    ? undefined
    : { end, followed: followed !== undefined };
};

const unsignedDescriptorBefore = (
  window: BinaryReader,
  at: number,
  entryBytes: number,
  minimumDataBytes = 0,
): boolean => {
  const narrow = entryBytes - UNSIGNED_DESCRIPTOR_BYTES;
  const wide = entryBytes - ZIP64_UNSIGNED_DESCRIPTOR_BYTES;
  return (
    (narrow >= minimumDataBytes &&
      at >= UNSIGNED_DESCRIPTOR_BYTES &&
      window.u32(at - 12) !== DATA_DESCRIPTOR_SIGNATURE &&
      window.u32(at - 8) === narrow) ||
    (wide >= minimumDataBytes &&
      at >= ZIP64_UNSIGNED_DESCRIPTOR_BYTES &&
      window.u32(at - 20) !== DATA_DESCRIPTOR_SIGNATURE &&
      window.u32(at - 16) === wide % 2 ** 32 &&
      window.u32(at - 12) === Math.floor(wide / 2 ** 32))
  );
};

const deferredEntryEnd = async (
  dataOffset: number,
  fileSize: number,
  scan: ZipEntrySource,
): Promise<number | undefined> => {
  let unfollowed: number | undefined;
  for (let start = dataOffset; start < fileSize;) {
    scan.checkpoint();
    const window = BinaryReader.fromView(
      await scan.read(start, Math.min(scan.windowBytes, fileSize - start)),
      true,
      "zip",
    );
    const { bytes } = window;
    const last = start + bytes.length >= fileSize;
    const searched = last
      ? bytes.length
      : bytes.length - DESCRIPTOR_LOOKAHEAD_BYTES;
    for (
      let at = bytes.indexOf(SIGNATURE_PREFIX);
      at !== -1 && at < searched;
      at = bytes.indexOf(SIGNATURE_PREFIX, at + 1)
    ) {
      const dataBytes = start + at - dataOffset;
      const match = descriptorEnd(window, at, dataBytes);
      if (match?.followed === true) return start + match.end;
      if (match !== undefined && dataBytes > 0)
        unfollowed ??= start + match.end;
      if (
        startsRecordSignature(bytes.subarray(at, at + SIGNATURE_BYTES)) &&
        unsignedDescriptorBefore(window, at, dataBytes)
      )
        return start + at;
    }
    if (last)
      return unsignedDescriptorBefore(
        window,
        bytes.length,
        fileSize - dataOffset,
        1,
      )
        ? fileSize
        : unfollowed;
    start += searched - ZIP64_UNSIGNED_DESCRIPTOR_BYTES;
  }
  return unfollowed;
};

const localStep = async (
  header: BinaryReader,
  at: Position,
  scan: ZipEntrySource,
): Promise<Step> => {
  if (at.available < ZIP_LOCAL_HEADER_BYTES)
    return cut("ZIP local file header", "header", at, ZIP_LOCAL_HEADER_BYTES);
  const compressed = header.u32(18);
  const dataOffset = zipLocalDataOffset(header, at.offset);
  if (dataOffset === undefined) return { shortfall: undefined };
  const deferred = (header.u16(6) & DATA_DESCRIPTOR_FLAG) !== 0;
  if (!deferred && compressed === ZIP_CLASSIC_DIRECTORY_LIMITS.size)
    return { shortfall: undefined };
  if (deferred && dataOffset > at.fileSize)
    return cut("ZIP local file header", "header", at, dataOffset - at.offset);
  const next = deferred
    ? await deferredEntryEnd(dataOffset, at.fileSize, scan)
    : dataOffset + compressed;
  if (next === undefined)
    return {
      shortfall: {
        detail: `ZIP end record is missing and no data descriptor was found for the entry at offset ${String(at.offset)}, so where that entry ends is undetermined`,
        offset: at.offset,
        field: "data",
      },
    };
  return next > at.fileSize
    ? cut("ZIP entry", "data", at, next - at.offset)
    : { next, directory: false };
};

const recordStep = async (
  bytes: Uint8Array,
  at: Position,
  directory: boolean,
  scan: ZipEntrySource,
): Promise<Step> => {
  if (bytes.length < SIGNATURE_BYTES)
    return at.offset > 0 && startsRecordSignature(bytes)
      ? cut("ZIP record signature", "header", at, SIGNATURE_BYTES)
      : { shortfall: undefined };
  const header = new BinaryReader(Buffer.from(bytes), true, "zip");
  const signature = header.u32(0);
  const endRecord = directory || at.offset === 0;
  if (signature === END_SIGNATURE && endRecord) return endStep(header, at);
  if (signature === ZIP64_END.signature && endRecord)
    return zip64EndStep(header, at);
  if (signature === CENTRAL_SIGNATURE && at.offset > 0)
    return centralStep(header, at);
  return signature === ZIP_LOCAL_HEADER_SIGNATURE && !directory
    ? localStep(header, at, scan)
    : { shortfall: undefined };
};

export const zipEntryShortfall = async (
  fileSize: number,
  read: PositionalRead,
  scan: ZipEntryScan,
): Promise<ZipEntryShortfall | undefined> => {
  if (!Number.isSafeInteger(fileSize) || fileSize < ZIP_EOCD_BYTES)
    return undefined;
  let offset = 0;
  let directory = false;
  for (let records = 0; offset < fileSize; records += 1) {
    scan.checkpoint();
    if (records > scan.maximumEntries * 2) return undefined;
    const at = { offset, available: fileSize - offset, fileSize };
    const bytes = await read(
      offset,
      Math.min(ZIP_CENTRAL_HEADER.bytes, at.available),
    );
    const step = await recordStep(bytes, at, directory, { ...scan, read });
    if ("shortfall" in step) return step.shortfall;
    directory = step.directory;
    offset = step.next;
  }
  return directory
    ? cut(
        "ZIP EOCD record",
        "directory",
        { offset, available: 0, fileSize },
        ZIP_EOCD_BYTES,
      ).shortfall
    : undefined;
};
