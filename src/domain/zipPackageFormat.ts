import { BinaryReader } from "./binaryContainer.js";
import {
  ZIP_CENTRAL_HEADER,
  readZipCentralExtent,
} from "./zip/zipCentralHeader.js";
import {
  ZIP_LOCAL_HEADER_BYTES,
  zipLocalDataOffset,
} from "./zip/zipLocalHeader.js";
import { ZIP_EXTRA_FIELD, lastZipExtraField } from "./zip/zipExtraFields.js";
import {
  type ZipEndOfCentralDirectory,
  ZIP_CLASSIC_DIRECTORY_LIMITS,
  ZIP64_END,
  ZIP64_LOCATOR,
  readZip64DirectoryRecord,
  readZip64Locator,
  zip64EndRecordOffsets,
  zip64EndUsesSingleVolume,
  zip64LocatorUsesSingleVolume,
  zipEndHasClassicDirectoryFields,
  zipEndOfCentralDirectoryCandidates,
  zipEndUsesSingleVolume,
  ZIP_EOCD_BYTES,
  ZIP_MAX_COMMENT_BYTES,
} from "./zipEndOfCentralDirectory.js";

export const ZIP_APPLICATION_PACKAGE_FORMATS = [
  "ipa",
  "apk",
  "msix",
  "appx",
  "hap",
  "hsp",
  "app-pack",
] as const;

export const ZIP_JVM_ARCHIVE_FORMATS = ["jar", "war", "ear"] as const;

export const isZipJvmArchiveFormat = (
  format: string,
): format is (typeof ZIP_JVM_ARCHIVE_FORMATS)[number] =>
  ZIP_JVM_ARCHIVE_FORMATS.some((candidate) => candidate === format);

export const ZIP_PACKAGE_FORMATS = [
  "zip",
  ...ZIP_APPLICATION_PACKAGE_FORMATS,
  ...ZIP_JVM_ARCHIVE_FORMATS,
] as const;
export type ZipPackageFormat = (typeof ZIP_PACKAGE_FORMATS)[number];

export const isZipPackageFormat = (
  format: string,
): format is ZipPackageFormat =>
  ZIP_PACKAGE_FORMATS.some((candidate) => candidate === format);

export const ZIP_SIGNATURES = [
  [0x50, 0x4b, 0x03, 0x04],
  [0x50, 0x4b, 0x05, 0x06],
  [0x50, 0x4b, 0x06, 0x06],
  [0x50, 0x4b, 0x07, 0x08],
] as const;

export const ZIP_SIGNATURE_BYTES = ZIP_SIGNATURES[0].length;

export const hasZipLocalHeader = (bytes: Uint8Array): boolean =>
  ZIP_SIGNATURES[0].every((byte, index) => bytes[index] === byte);

export const hasZipSignature = (bytes: Uint8Array): boolean =>
  bytes.length >= ZIP_SIGNATURE_BYTES &&
  ZIP_SIGNATURES.some((signature) =>
    signature.every((byte, index) => bytes[index] === byte),
  );

export const zipSignatureShortfall = (prefix: Uint8Array, fileSize: number) => {
  if (
    prefix.length !== fileSize ||
    prefix.length === 0 ||
    prefix.length >= ZIP_SIGNATURE_BYTES ||
    !ZIP_SIGNATURES.some((signature) =>
      signature
        .slice(0, prefix.length)
        .every((byte, index) => byte === prefix[index]),
    )
  )
    return undefined;
  return { availableBytes: prefix.length, requiredBytes: ZIP_SIGNATURE_BYTES };
};

const ZIP_DATA_DESCRIPTOR_BYTES = 16;

const ZIP_RECORD_HEADERS = [
  [ZIP_SIGNATURES[0], ZIP_LOCAL_HEADER_BYTES, "ZIP local file header"],
  [ZIP_SIGNATURES[1], ZIP_EOCD_BYTES, "ZIP EOCD record"],
  [ZIP_SIGNATURES[2], ZIP64_END.fixedBytes, "ZIP64 EOCD record"],
  [ZIP_SIGNATURES[3], ZIP_DATA_DESCRIPTOR_BYTES, "ZIP data descriptor"],
] as const;

const ZIP_MAX_FIXED_RECORD_BYTES = Math.max(
  ...ZIP_RECORD_HEADERS.map(([, requiredBytes]) => requiredBytes),
);

export const zipRecordShortfall = async (
  fileSize: number,
  read: PositionalRead,
): Promise<
  | {
      readonly label: string;
      readonly availableBytes: number;
      readonly requiredBytes: number;
    }
  | undefined
> => {
  if (
    !Number.isSafeInteger(fileSize) ||
    fileSize < ZIP_SIGNATURE_BYTES ||
    fileSize >= ZIP_MAX_FIXED_RECORD_BYTES
  )
    return undefined;
  const prefix = await read(0, ZIP_SIGNATURE_BYTES);
  for (const [signature, requiredBytes, label] of ZIP_RECORD_HEADERS)
    if (signature.every((byte, index) => prefix[index] === byte))
      return fileSize < requiredBytes
        ? { label, availableBytes: fileSize, requiredBytes }
        : undefined;
  return undefined;
};

export const zipPackageTruncation = async (
  prefix: Uint8Array,
  fileSize: number,
): Promise<
  | {
      readonly reason: string;
      readonly extent: {
        readonly availableBytes: number;
        readonly requiredBytes: number;
      };
    }
  | undefined
> => {
  const signature = zipSignatureShortfall(prefix, fileSize);
  if (signature !== undefined)
    return {
      reason: "ends inside its four-byte ZIP signature",
      extent: signature,
    };
  if (!hasZipSignature(prefix)) return undefined;
  const record = await zipRecordShortfall(fileSize, (position, length) =>
    Promise.resolve(prefix.subarray(position, position + length)),
  );
  return record === undefined
    ? undefined
    : {
        reason: `ends inside its ${String(record.requiredBytes)}-byte ${record.label}`,
        extent: {
          availableBytes: record.availableBytes,
          requiredBytes: record.requiredBytes,
        },
      };
};

export type PositionalRead = (
  position: number,
  length: number,
) => Promise<Uint8Array>;

type TrailingDirectory = {
  readonly end: number;
  readonly size: bigint;
  readonly offset: bigint;
  readonly entries: bigint;
};

const zipReader = (bytes: Uint8Array): BinaryReader =>
  new BinaryReader(Buffer.from(bytes), true, "zip");

const trailingDirectory = async (
  end: number,
  classic: ZipEndOfCentralDirectory,
  read: PositionalRead,
): Promise<TrailingDirectory | undefined> => {
  const locatorAt = end - ZIP64_LOCATOR.bytes;
  const locator =
    locatorAt < 0
      ? undefined
      : readZip64Locator(
          zipReader(await read(locatorAt, ZIP64_LOCATOR.bytes)),
          0,
        );
  if (locator !== undefined) {
    for (const at of zip64EndRecordOffsets(locator.recordOffset, locatorAt)) {
      if (at < 0) continue;
      const record = readZip64DirectoryRecord(
        zipReader(await read(at, ZIP64_END.fixedBytes)),
        0,
        locatorAt - at,
      );
      if (!record.ok || record.value.end !== locatorAt - at) continue;
      if (
        !zipEndUsesSingleVolume(classic, "zip64Classic") ||
        !zip64LocatorUsesSingleVolume(locator) ||
        !zip64EndUsesSingleVolume(record.value) ||
        record.value.entriesOnDisk !== record.value.totalEntries
      )
        return undefined;
      return {
        end: at,
        size: record.value.directorySize,
        offset: record.value.directoryOffset,
        entries: record.value.totalEntries,
      };
    }
  }
  if (!zipEndHasClassicDirectoryFields(classic)) return undefined;
  return {
    end,
    size: BigInt(classic.directorySize),
    offset: BigInt(classic.directoryOffset),
    entries: BigInt(classic.totalEntries),
  };
};

const firstLocalOffset = async (
  reader: BinaryReader,
  directory: number,
  extent: { readonly extra: number; readonly comment: number },
  read: PositionalRead,
): Promise<bigint | undefined> => {
  const layout = ZIP_CENTRAL_HEADER;
  const offset = reader.u32(layout.localHeaderOffset);
  const diskStart = reader.u16(layout.diskStartOffset);
  const diskSentinel = ZIP_CLASSIC_DIRECTORY_LIMITS.count;
  if (diskStart !== 0 && diskStart !== diskSentinel) return undefined;
  if (offset !== ZIP_CLASSIC_DIRECTORY_LIMITS.offset && diskStart === 0)
    return BigInt(offset);
  const length = extent.comment - extent.extra;
  const extra = Buffer.from(await read(directory + extent.extra, length));
  if (extra.length !== length) return undefined;
  const fields = new BinaryReader(extra, true, "zip");
  const selected = lastZipExtraField(fields, 0, length, ZIP_EXTRA_FIELD.zip64);
  if (!selected.ok || selected.value === undefined) return undefined;
  const { start, end } = selected.value;
  const sentinel = ZIP_CLASSIC_DIRECTORY_LIMITS.size;
  let at =
    start +
    (reader.u32(layout.uncompressedSizeOffset) === sentinel ? 8 : 0) +
    (reader.u32(layout.compressedSizeOffset) === sentinel ? 8 : 0);
  const localOffset =
    offset === ZIP_CLASSIC_DIRECTORY_LIMITS.offset
      ? at + 8 <= end
        ? fields.word(at, 64)
        : undefined
      : BigInt(offset);
  if (localOffset === undefined) return undefined;
  if (offset === ZIP_CLASSIC_DIRECTORY_LIMITS.offset) at += 8;
  if (diskStart === diskSentinel && (at + 4 > end || fields.u32(at) !== 0))
    return undefined;
  return localOffset;
};

export const hasTrailingZipArchive = async (
  size: number,
  read: PositionalRead,
): Promise<boolean> => {
  if (!Number.isSafeInteger(size) || size < ZIP_EOCD_BYTES) return false;
  const tailStart = Math.max(0, size - ZIP_EOCD_BYTES - ZIP_MAX_COMMENT_BYTES);
  const tail = Buffer.from(await read(tailStart, size - tailStart));
  if (tail.length !== size - tailStart) return false;
  for (const candidate of zipEndOfCentralDirectoryCandidates(tail)) {
    const frame = await trailingDirectory(
      tailStart + candidate.offset,
      candidate,
      read,
    );
    if (
      frame === undefined ||
      frame.entries === 0n ||
      frame.size < BigInt(ZIP_CENTRAL_HEADER.bytes) ||
      frame.size > BigInt(frame.end)
    )
      continue;
    const directoryBytes = Number(frame.size);
    const directory = frame.end - directoryBytes;
    if (frame.offset > BigInt(directory)) continue;
    const shift = directory - Number(frame.offset);
    const headerReader = zipReader(
      await read(directory, ZIP_CENTRAL_HEADER.bytes),
    );
    const extent = readZipCentralExtent(headerReader, 0, directoryBytes);
    if (!extent.ok) continue;
    const declaredLocal = await firstLocalOffset(
      headerReader,
      directory,
      extent.value,
      read,
    );
    if (
      declaredLocal === undefined ||
      declaredLocal > BigInt(directory - shift)
    )
      continue;
    const localOffset = Number(declaredLocal) + shift;
    if (localOffset === 0 || localOffset > directory - ZIP_LOCAL_HEADER_BYTES)
      continue;
    const dataOffset = zipLocalDataOffset(
      zipReader(await read(localOffset, ZIP_LOCAL_HEADER_BYTES)),
      localOffset,
    );
    if (dataOffset !== undefined && dataOffset <= directory) return true;
  }
  return false;
};

type ZipPackageName = ZipPackageFormat | "aar" | "aab";
const zipPackageName = (path: string): ZipPackageName | undefined => {
  const lower = path.toLowerCase();
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".ipa")) return "ipa";
  if (lower.endsWith(".aab")) return "aab";
  if (lower.endsWith(".aar")) return "aar";
  if (lower.endsWith(".apk")) return "apk";
  if (lower.endsWith(".msix") || lower.endsWith(".msixbundle")) return "msix";
  if (lower.endsWith(".appx") || lower.endsWith(".appxbundle")) return "appx";
  if (lower.endsWith(".hap")) return "hap";
  if (lower.endsWith(".hsp")) return "hsp";
  return ZIP_JVM_ARCHIVE_FORMATS.find((format) => lower.endsWith(`.${format}`));
};

const inventoryFormat = (name: ZipPackageName): ZipPackageFormat =>
  name === "aab" || name === "aar" ? "zip" : name;

export const zipPackageFormatForPath = (
  path: string,
): ZipPackageFormat | undefined => {
  const name = zipPackageName(path);
  return name === undefined ? undefined : inventoryFormat(name);
};

export type AndroidZipProbe = "manifest-or-dex" | "dex-only";

export const zipRootPackageSelection = (
  path: string,
): {
  readonly format: ZipPackageFormat;
  readonly androidProbe: AndroidZipProbe | null;
} => {
  const name =
    path.slice(-4).toLowerCase() === ".app"
      ? "app-pack"
      : (zipPackageName(path) ?? "zip");
  const androidProbe =
    name === "aar"
      ? "dex-only"
      : name === "zip" || isZipJvmArchiveFormat(name)
        ? "manifest-or-dex"
        : null;
  return { format: inventoryFormat(name), androidProbe };
};

export const zipRootPackageFormat = (path: string): ZipPackageFormat =>
  zipRootPackageSelection(path).format;

export const ZIP_NON_ENTRY_LIMITATION =
  "ZIP inventory lists central-directory entries only. Non-entry bytes, including leading bytes before the first entry such as a self-extractor stub, an APK Signing Block before the central directory or a ZIP comment after it, are not occurrences.";
