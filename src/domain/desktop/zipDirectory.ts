import { crc32 } from "node:zlib";

import { BinaryReader } from "../binaryContainer.js";
import {
  ZIP_CLASSIC_DIRECTORY_LIMITS,
  ZIP64_END,
  ZIP64_LOCATOR,
  ZIP_EOCD_BYTES,
  ZIP_DIRECTORY_SIGNATURE,
  readZip64DirectoryRecord,
  readZip64Locator,
  zip64EndRecordOffsets,
  zip64EndUsesSingleVolume,
  zip64LocatorUsesSingleVolume,
  zipEndOfCentralDirectoryCandidates,
  zipEndUsesSingleVolume,
  type ZipEndOfCentralDirectory,
} from "../zipEndOfCentralDirectory.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
import {
  ZIP_CENTRAL_HEADER,
  readZipCentralExtent,
} from "../zip/zipCentralHeader.js";
import { ZIP_EXTRA_FIELD, lastZipExtraField } from "../zip/zipExtraFields.js";
import type { ZipLocalRecord } from "../zip/zipMemberRegion.js";

const UTF8_NAME = 0x800;
const UNIX_TYPE = 0o170000;
const UNIX_DIRECTORY = 0o040000;
const MSDOS_DIRECTORY = 0x10;
export interface ZipDirectory {
  readonly start: number;
  readonly declaredOffset: number;
  readonly records: readonly Uint8Array[];
  readonly count: number;
  readonly centralRecordCount: number;
  readonly memberCoverage?: {
    readonly locals: readonly ZipLocalRecord[];
    readonly zip64: boolean;
  };
}

const directoryCandidate = (
  reader: BinaryReader,
  eocd: ZipEndOfCentralDirectory,
) => {
  const end = eocd.offset;
  const { totalEntries, directorySize, directoryOffset } = eocd;
  const classic =
    zipEndUsesSingleVolume(eocd) && eocd.entriesOnDisk === totalEntries
      ? {
          end,
          size: directorySize,
          declaredOffset: directoryOffset,
          entries: BigInt(totalEntries),
        }
      : undefined;
  const locatorOffset = end - ZIP64_LOCATOR.bytes;
  const locator = readZip64Locator(reader, locatorOffset);
  if (locator === undefined) return classic;
  for (const at of zip64EndRecordOffsets(locator.recordOffset, locatorOffset)) {
    const record = readZip64DirectoryRecord(reader, at, locatorOffset);
    if (!record.ok || record.value.end !== locatorOffset) continue;
    if (
      !zipEndUsesSingleVolume(eocd, "zip64Classic") ||
      !zip64LocatorUsesSingleVolume(locator) ||
      !zip64EndUsesSingleVolume(record.value) ||
      record.value.entriesOnDisk !== record.value.totalEntries
    )
      return undefined;
    return {
      end: at,
      size: Number(record.value.directorySize),
      declaredOffset: Number(record.value.directoryOffset),
      entries: record.value.totalEntries,
    };
  }
  const limits = ZIP_CLASSIC_DIRECTORY_LIMITS;
  const deferred =
    totalEntries === limits.count ||
    directorySize === limits.size ||
    directoryOffset === limits.offset;
  return deferred ? undefined : classic;
};

const validDirectorySuffix = (
  reader: BinaryReader,
  at: number,
  end: number,
): boolean => {
  const layout = ZIP_DIRECTORY_SIGNATURE;
  return (
    at === end ||
    (end - at >= layout.bytes &&
      reader.u32(at) === layout.signature &&
      at + layout.bytes + reader.u16(at + layout.sizeOffset) === end)
  );
};

const directoryEnd = (reader: BinaryReader) => {
  let empty: ReturnType<typeof directoryCandidate>;
  for (const eocd of zipEndOfCentralDirectoryCandidates(reader.bytes)) {
    const candidate = directoryCandidate(reader, eocd);
    if (candidate === undefined) continue;
    const { end, size, entries } = candidate;
    const start = end - size;
    if (start < 0 || entries * BigInt(ZIP_CENTRAL_HEADER.bytes) > BigInt(size))
      continue;
    if (entries === 0n) {
      if (empty === undefined && validDirectorySuffix(reader, start, end))
        empty = candidate;
      continue;
    }
    const first = readZipCentralExtent(reader, start, end);
    if (first.ok) return { ...candidate, first };
  }
  return empty === undefined ? undefined : { ...empty, first: undefined };
};

interface RecordName {
  readonly name: number;
  readonly extra: number;
  readonly comment: number;
  readonly flags: number;
}

const unicodePath = (
  reader: BinaryReader,
  { name, extra, comment, flags }: RecordName,
): Uint8Array | undefined | null => {
  const selected = lastZipExtraField(
    reader,
    extra,
    comment,
    ZIP_EXTRA_FIELD.unicodePath,
  );
  if (!selected.ok) return null;
  if (selected.value === undefined) return undefined;
  const { start, end } = selected.value;
  const { bytes } = reader;
  return end - start >= 5 &&
    bytes[start] === 1 &&
    (flags & UTF8_NAME) === 0 &&
    reader.u32(start + 1) === crc32(bytes.subarray(name, extra))
    ? bytes.subarray(start + 5, end)
    : undefined;
};

const endsInSlash = (
  reader: BinaryReader,
  record: RecordName,
): boolean | undefined => {
  const unicode =
    record.comment > record.extra ? unicodePath(reader, record) : undefined;
  if (unicode === null) return undefined;
  const { bytes } = reader;
  const utf8 =
    unicode ??
    ((record.flags & UTF8_NAME) === 0
      ? undefined
      : bytes.subarray(record.name, record.extra));
  if (utf8 === undefined)
    return record.extra > record.name && bytes[record.extra - 1] === 0x2f;
  return decodeUtf8PreservingBomOrNull(utf8)?.endsWith("/");
};

const isDirectory = (
  reader: BinaryReader,
  at: number,
  record: RecordName,
): boolean | undefined => {
  const slash = endsInSlash(reader, record);
  if (slash !== false) return slash;
  const external = reader.u32(at + 38);
  return (
    ((external >>> 16) & UNIX_TYPE) === UNIX_DIRECTORY ||
    (reader.u16(at + 4) >> 8 === 0 && (external & MSDOS_DIRECTORY) !== 0)
  );
};

const needsZip64Fields = (
  compressedSize: number,
  uncompressedSize: number,
  localOffset: number,
) =>
  compressedSize === ZIP_CLASSIC_DIRECTORY_LIMITS.size ||
  uncompressedSize === ZIP_CLASSIC_DIRECTORY_LIMITS.size ||
  localOffset === ZIP_CLASSIC_DIRECTORY_LIMITS.offset;

export const scanZipDirectory = (
  bytes: Uint8Array,
  keep: number,
  options?: { readonly payloadDirectories?: boolean },
): ZipDirectory | undefined => {
  const payloadDirectories = options?.payloadDirectories === true;
  const reader = BinaryReader.fromView(bytes, true, "zip");
  const located = directoryEnd(reader);
  if (located === undefined) return undefined;
  const start = located.end - located.size;
  const records: Uint8Array[] = [];
  const locals: ZipLocalRecord[] | undefined = payloadDirectories
    ? []
    : undefined;
  let zip64 = false;
  let count = 0;
  const total = Number(located.entries);
  let at = start;
  for (let seen = 0; seen < total; seen += 1) {
    const extent =
      seen === 0
        ? located.first
        : readZipCentralExtent(reader, at, located.end);
    if (!extent?.ok) return undefined;
    const { name, extra, comment, next } = extent.value;
    const flags = reader.u16(at + 8);
    const directory = isDirectory(reader, at, { name, extra, comment, flags });
    if (directory === undefined) return undefined;
    const compressedSize = reader.u32(
      at + ZIP_CENTRAL_HEADER.compressedSizeOffset,
    );
    const uncompressedSize = reader.u32(
      at + ZIP_CENTRAL_HEADER.uncompressedSizeOffset,
    );
    if (locals !== undefined && locals.length < keep) {
      const localOffset = reader.u32(at + ZIP_CENTRAL_HEADER.localHeaderOffset);
      zip64 ||= needsZip64Fields(compressedSize, uncompressedSize, localOffset);
      locals.push({
        rawFilename: bytes.subarray(name, extra),
        offset: localOffset,
        compressedSize,
        uncompressedSize,
        crc32: reader.u32(at + 16),
        zip64: false,
        dataDescriptor: (flags & 0x8) !== 0,
      });
    }
    const carriesBytes = compressedSize !== 0 || uncompressedSize !== 0;
    if (!directory || (payloadDirectories && carriesBytes)) {
      count += 1;
      if (records.length < keep) records.push(bytes.subarray(at, next));
    }
    at = next;
  }
  if (total > 0 && !validDirectorySuffix(reader, at, located.end))
    return undefined;
  return {
    start,
    declaredOffset: located.declaredOffset,
    records,
    count,
    centralRecordCount: total,
    ...(locals?.length === total ? { memberCoverage: { locals, zip64 } } : {}),
  };
};

export const boundedDirectoryTail = (directory: ZipDirectory): Uint8Array => {
  const size = directory.records.reduce(
    (total, record) => total + record.length,
    0,
  );
  const {
    count: maxCount,
    size: maxSize,
    offset: maxOffset,
  } = ZIP_CLASSIC_DIRECTORY_LIMITS;
  const count = directory.records.length;
  const offset =
    directory.declaredOffset <= maxOffset
      ? directory.declaredOffset
      : directory.start;
  const wide = count >= maxCount || size >= maxSize || offset >= maxOffset;
  const wideBytes = wide ? ZIP64_END.fixedBytes + ZIP64_LOCATOR.bytes : 0;
  const tail = new Uint8Array(size + wideBytes + ZIP_EOCD_BYTES);
  let at = 0;
  for (const record of directory.records) {
    tail.set(record, at);
    at += record.length;
  }
  if (wide) {
    const record = new DataView(tail.buffer, size, ZIP64_END.fixedBytes);
    record.setUint32(0, ZIP64_END.signature, true);
    record.setBigUint64(
      ZIP64_END.sizeOffset,
      BigInt(ZIP64_END.fixedBytes - ZIP64_END.sizePrefixBytes),
      true,
    );
    record.setUint16(12, 45, true);
    record.setUint16(14, 45, true);
    record.setBigUint64(ZIP64_END.entriesOnDiskOffset, BigInt(count), true);
    record.setBigUint64(ZIP64_END.totalEntriesOffset, BigInt(count), true);
    record.setBigUint64(ZIP64_END.directorySizeOffset, BigInt(size), true);
    record.setBigUint64(ZIP64_END.directoryOffset, BigInt(offset), true);
    const locator = new DataView(
      tail.buffer,
      size + ZIP64_END.fixedBytes,
      ZIP64_LOCATOR.bytes,
    );
    locator.setUint32(0, ZIP64_LOCATOR.signature, true);
    locator.setBigUint64(
      ZIP64_LOCATOR.recordOffset,
      BigInt(offset) + BigInt(size),
      true,
    );
    locator.setUint32(ZIP64_LOCATOR.totalDisksOffset, 1, true);
  }
  const end = new DataView(tail.buffer, size + wideBytes, ZIP_EOCD_BYTES);
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, Math.min(count, maxCount), true);
  end.setUint16(10, Math.min(count, maxCount), true);
  end.setUint32(12, Math.min(size, maxSize), true);
  end.setUint32(16, Math.min(offset, maxOffset), true);
  return tail;
};
