import { BinaryReader } from "./binaryContainer.js";
import { err, ok, type Result } from "./result.js";

export const ZIP_DIRECTORY_SIGNATURE = {
  signature: 0x05054b50,
  bytes: 6,
  sizeOffset: 4,
} as const;

export const ZIP_EOCD_BYTES = 22;
export const ZIP_MAX_COMMENT_BYTES = 0xffff;

export const ZIP_CLASSIC_DIRECTORY_LIMITS = {
  count: 0xffff,
  size: 0xffffffff,
  offset: 0xffffffff,
} as const;

export const ZIP64_END = {
  signature: 0x06064b50,
  fixedBytes: 56,
  sizePrefixBytes: 12,
  sizeOffset: 4,
  diskOffset: 16,
  directoryDiskOffset: 20,
  entriesOnDiskOffset: 24,
  totalEntriesOffset: 32,
  directorySizeOffset: 40,
  directoryOffset: 48,
} as const;

export const ZIP64_LOCATOR = {
  signature: 0x07064b50,
  bytes: 20,
  diskOffset: 4,
  recordOffset: 8,
  totalDisksOffset: 16,
} as const;

export const zip64EndRecordOffsets = (declared: bigint, locator: number) => {
  const fallback = locator - ZIP64_END.fixedBytes;
  return [declared <= BigInt(fallback) ? Number(declared) : -1, fallback];
};

type Zip64Locator = {
  readonly disk: number;
  readonly totalDisks: number;
  readonly recordOffset: bigint;
};

export const readZip64Locator = (
  reader: BinaryReader,
  offset: number,
): Zip64Locator | undefined => {
  if (
    offset < 0 ||
    offset + ZIP64_LOCATOR.bytes > reader.bytes.length ||
    reader.u32(offset) !== ZIP64_LOCATOR.signature
  )
    return undefined;
  return {
    disk: reader.u32(offset + ZIP64_LOCATOR.diskOffset),
    totalDisks: reader.u32(offset + ZIP64_LOCATOR.totalDisksOffset),
    recordOffset: reader.word(offset + ZIP64_LOCATOR.recordOffset, 64),
  };
};

export const zip64EndRecordBytes = (reader: BinaryReader, offset: number) => {
  const bytes =
    BigInt(ZIP64_END.sizePrefixBytes) +
    reader.word(offset + ZIP64_END.sizeOffset, 64);
  return bytes >= BigInt(ZIP64_END.fixedBytes) &&
    bytes <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(bytes)
    : undefined;
};

type Zip64DirectoryRecord = {
  readonly end: number;
  readonly disk: number;
  readonly directoryDisk: number;
  readonly entriesOnDisk: bigint;
  readonly totalEntries: bigint;
  readonly directorySize: bigint;
  readonly directoryOffset: bigint;
};

export const readZip64DirectoryRecord = (
  reader: BinaryReader,
  offset: number,
  limit: number,
): Result<Zip64DirectoryRecord, "fixed-fields" | "signature" | "size"> => {
  const room = limit - offset;
  if (
    offset < 0 ||
    Math.min(room, reader.bytes.length - offset) < ZIP64_END.fixedBytes
  )
    return err("fixed-fields");
  if (reader.u32(offset) !== ZIP64_END.signature) return err("signature");
  const bytes = zip64EndRecordBytes(reader, offset);
  if (bytes === undefined || bytes > room) return err("size");
  return ok({
    end: offset + bytes,
    disk: reader.u32(offset + ZIP64_END.diskOffset),
    directoryDisk: reader.u32(offset + ZIP64_END.directoryDiskOffset),
    entriesOnDisk: reader.word(offset + ZIP64_END.entriesOnDiskOffset, 64),
    totalEntries: reader.word(offset + ZIP64_END.totalEntriesOffset, 64),
    directorySize: reader.word(offset + ZIP64_END.directorySizeOffset, 64),
    directoryOffset: reader.word(offset + ZIP64_END.directoryOffset, 64),
  });
};

const EOCD_SIGNATURE = 0x06054b50;
const EOCD_SIGNATURE_BYTES = Buffer.alloc(4);
EOCD_SIGNATURE_BYTES.writeUInt32LE(EOCD_SIGNATURE);

export const ZIP_CLASSIC_DISK_OFFSETS = { disk: 4, directoryDisk: 6 } as const;

export const ZIP_SINGLE_VOLUME = {
  classic: [0],
  zip64Classic: [0, 0xffff],
  zip64Locator: [
    [ZIP64_LOCATOR.diskOffset, 0],
    [ZIP64_LOCATOR.totalDisksOffset, 1],
  ],
  zip64End: [
    [ZIP64_END.diskOffset, 0],
    [ZIP64_END.directoryDiskOffset, 0],
  ],
} as const;

export interface ZipEndOfCentralDirectory {
  readonly offset: number;
  readonly disk: number;
  readonly directoryDisk: number;
  readonly entriesOnDisk: number;
  readonly totalEntries: number;
  readonly directorySize: number;
  readonly directoryOffset: number;
  readonly commentLength: number;
}

export const zipEndUsesSingleVolume = (
  {
    disk,
    directoryDisk,
  }: Pick<ZipEndOfCentralDirectory, "disk" | "directoryDisk">,
  layout: "classic" | "zip64Classic" = "classic",
): boolean => {
  const allowed: readonly number[] = ZIP_SINGLE_VOLUME[layout];
  return allowed.includes(disk) && allowed.includes(directoryDisk);
};

export const zipEndHasClassicDirectoryFields = (
  end: ZipEndOfCentralDirectory,
): boolean =>
  zipEndUsesSingleVolume(end) &&
  end.entriesOnDisk === end.totalEntries &&
  end.totalEntries !== ZIP_CLASSIC_DIRECTORY_LIMITS.count &&
  end.directorySize !== ZIP_CLASSIC_DIRECTORY_LIMITS.size &&
  end.directoryOffset !== ZIP_CLASSIC_DIRECTORY_LIMITS.offset;

export const zip64LocatorUsesSingleVolume = ({
  disk,
  totalDisks,
}: Zip64Locator): boolean =>
  disk === ZIP_SINGLE_VOLUME.zip64Locator[0][1] &&
  totalDisks === ZIP_SINGLE_VOLUME.zip64Locator[1][1];

export const zip64EndUsesSingleVolume = ({
  disk,
  directoryDisk,
}: Zip64DirectoryRecord): boolean =>
  disk === ZIP_SINGLE_VOLUME.zip64End[0][1] &&
  directoryDisk === ZIP_SINGLE_VOLUME.zip64End[1][1];

export const readZipEndOfCentralDirectory = (
  reader: BinaryReader,
  offset: number,
): ZipEndOfCentralDirectory | undefined => {
  if (
    offset < 0 ||
    offset > reader.bytes.length - ZIP_EOCD_BYTES ||
    reader.u32(offset) !== EOCD_SIGNATURE
  )
    return undefined;
  return {
    offset,
    disk: reader.u16(offset + ZIP_CLASSIC_DISK_OFFSETS.disk),
    directoryDisk: reader.u16(offset + ZIP_CLASSIC_DISK_OFFSETS.directoryDisk),
    entriesOnDisk: reader.u16(offset + 8),
    totalEntries: reader.u16(offset + 10),
    directorySize: reader.u32(offset + 12),
    directoryOffset: reader.u32(offset + 16),
    commentLength: reader.u16(offset + 20),
  };
};

export function* zipEndOfCentralDirectoryCandidates(
  bytes: Uint8Array,
): Generator<ZipEndOfCentralDirectory> {
  const earliest = Math.max(
    0,
    bytes.byteLength - ZIP_EOCD_BYTES - ZIP_MAX_COMMENT_BYTES,
  );
  const tail = Buffer.from(
    bytes.buffer,
    bytes.byteOffset + earliest,
    bytes.byteLength - earliest,
  );
  const reader = new BinaryReader(tail, true, "zip");
  for (let searchFrom = tail.length - ZIP_EOCD_BYTES; searchFrom >= 0;) {
    const offset = tail.lastIndexOf(EOCD_SIGNATURE_BYTES, searchFrom);
    if (offset < 0) break;
    searchFrom = offset - 1;
    const end = readZipEndOfCentralDirectory(reader, offset);
    if (end?.commentLength === tail.length - offset - ZIP_EOCD_BYTES)
      yield { ...end, offset: earliest + offset };
  }
}
