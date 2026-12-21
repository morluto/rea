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
  ZIP_MAX_COMMENT_BYTES,
  zipEndOfCentralDirectoryCandidates,
} from "../zipEndOfCentralDirectory.js";

const SIGNATURE_BYTES = 4;
const DATA_DESCRIPTOR_FLAG = 0x08;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const RECORD_SIGNATURES = [
  [0x50, 0x4b, 0x01, 0x02],
  [0x50, 0x4b, 0x03, 0x04],
  [0x50, 0x4b, 0x05, 0x06],
] as const;
const ZIP64_END_SIGNATURE = Buffer.from([0x50, 0x4b, 0x06, 0x06]);

export type ZipEntryShortfall = {
  readonly detail: string;
  readonly offset: number;
  readonly field: string;
  readonly extent: {
    readonly availableBytes: number;
    readonly requiredBytes: number;
  };
};

type Position = {
  readonly offset: number;
  readonly available: number;
  readonly fileSize: number;
};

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

const localStep = (header: BinaryReader, at: Position): Step => {
  if (at.available < ZIP_LOCAL_HEADER_BYTES)
    return cut("ZIP local file header", "header", at, ZIP_LOCAL_HEADER_BYTES);
  const compressed = header.u32(18);
  const dataOffset = zipLocalDataOffset(header, at.offset);
  if (
    dataOffset === undefined ||
    (header.u16(6) & DATA_DESCRIPTOR_FLAG) !== 0 ||
    compressed === ZIP_CLASSIC_DIRECTORY_LIMITS.size
  )
    return { shortfall: undefined };
  const next = dataOffset + compressed;
  return next > at.fileSize
    ? cut("ZIP entry", "data", at, next - at.offset)
    : { next, directory: false };
};

const recordStep = (
  bytes: Uint8Array,
  at: Position,
  directory: boolean,
): Step => {
  if (bytes.length < SIGNATURE_BYTES)
    return at.offset > 0 && startsRecordSignature(bytes)
      ? cut("ZIP record signature", "header", at, SIGNATURE_BYTES)
      : { shortfall: undefined };
  const header = new BinaryReader(Buffer.from(bytes), true, "zip");
  const signature = header.u32(0);
  if (signature === END_SIGNATURE && directory)
    return cut("ZIP EOCD record", "directory", at, ZIP_EOCD_BYTES);
  if (signature === CENTRAL_SIGNATURE && at.offset > 0)
    return centralStep(header, at);
  return signature === ZIP_LOCAL_HEADER_SIGNATURE && !directory
    ? localStep(header, at)
    : { shortfall: undefined };
};

const hasEndRecord = async (
  fileSize: number,
  read: PositionalRead,
): Promise<boolean> => {
  const tailStart = Math.max(
    0,
    fileSize - ZIP_EOCD_BYTES - ZIP_MAX_COMMENT_BYTES,
  );
  const tail = await read(tailStart, fileSize - tailStart);
  return (
    tail.length !== fileSize - tailStart ||
    !zipEndOfCentralDirectoryCandidates(tail).next().done ||
    Buffer.from(tail).includes(ZIP64_END_SIGNATURE)
  );
};

export const zipEntryShortfall = async (
  fileSize: number,
  read: PositionalRead,
): Promise<ZipEntryShortfall | undefined> => {
  if (
    !Number.isSafeInteger(fileSize) ||
    fileSize < ZIP_LOCAL_HEADER_BYTES ||
    (await hasEndRecord(fileSize, read))
  )
    return undefined;
  let offset = 0;
  let directory = false;
  while (offset < fileSize) {
    const at = { offset, available: fileSize - offset, fileSize };
    const bytes = await read(
      offset,
      Math.min(ZIP_CENTRAL_HEADER.bytes, at.available),
    );
    const step = recordStep(bytes, at, directory);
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
