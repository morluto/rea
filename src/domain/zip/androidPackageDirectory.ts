import { BinaryReader } from "../binaryContainer.js";
import type { AndroidZipProbe, PositionalRead } from "../zipPackageFormat.js";
import {
  ZIP_EOCD_BYTES,
  ZIP_MAX_COMMENT_BYTES,
  zipEndHasClassicDirectoryFields,
  zipEndOfCentralDirectoryCandidates,
  type ZipEndOfCentralDirectory,
} from "../zipEndOfCentralDirectory.js";
import {
  ZIP_CENTRAL_HEADER,
  readZipCentralExtent,
} from "./zipCentralHeader.js";

export const ANDROID_ZIP_DIRECTORY_PROBE_BYTES = 8 * 1024 * 1024;

const MANIFEST = Buffer.from("AndroidManifest.xml");
const CLASSES = Buffer.from("classes");
const DEX = Buffer.from(".dex");

const sameBytes = (
  name: Uint8Array,
  at: number,
  expected: Uint8Array,
): boolean => {
  for (let index = 0; index < expected.length; index += 1)
    if (name[at + index] !== expected[index]) return false;
  return true;
};

const isRootAndroidPackageEntryName = (
  name: Uint8Array,
  probe: AndroidZipProbe,
): boolean => {
  if (
    probe === "manifest-or-dex" &&
    name.length === MANIFEST.length &&
    sameBytes(name, 0, MANIFEST)
  )
    return true;
  if (
    name.length < CLASSES.length + DEX.length ||
    !sameBytes(name, 0, CLASSES) ||
    !sameBytes(name, name.length - DEX.length, DEX)
  )
    return false;
  for (
    let index = CLASSES.length;
    index < name.length - DEX.length;
    index += 1
  ) {
    const byte = name[index];
    if (byte === undefined || byte < 0x30 || byte > 0x39) return false;
  }
  return true;
};

const directoryDeclaresAndroidPackage = async (
  tailStart: number,
  candidate: ZipEndOfCentralDirectory,
  read: PositionalRead,
  probe: AndroidZipProbe,
): Promise<boolean | undefined> => {
  if (!zipEndHasClassicDirectoryFields(candidate)) return undefined;
  const { directorySize, entriesOnDisk, directoryOffset } = candidate;
  const eocd = tailStart + candidate.offset;
  if (!Number.isSafeInteger(eocd) || directorySize > eocd) return undefined;
  const directory = eocd - directorySize;
  if (directory < directoryOffset) return undefined;
  if (entriesOnDisk === 0 || directorySize < ZIP_CENTRAL_HEADER.bytes)
    return undefined;
  const headerBytes = ZIP_CENTRAL_HEADER.bytes;
  const header = Buffer.from(await read(directory, headerBytes));
  if (
    header.length !== headerBytes ||
    new BinaryReader(header, true, "zip").u32(0) !==
      ZIP_CENTRAL_HEADER.signature
  )
    return undefined;
  const remainder =
    directorySize === headerBytes
      ? Buffer.alloc(0)
      : Buffer.from(
          await read(directory + headerBytes, directorySize - headerBytes),
        );
  const bytes = Buffer.concat([header, remainder]);
  const reader = new BinaryReader(bytes, true, "zip");
  let at = 0;
  let seen = 0;
  while (at < directorySize) {
    if (seen >= entriesOnDisk) return undefined;
    const extent = readZipCentralExtent(reader, at, directorySize);
    if (!extent.ok) return undefined;
    const { name, extra, next } = extent.value;
    if (
      extra <= bytes.length &&
      isRootAndroidPackageEntryName(bytes.subarray(name, extra), probe)
    )
      return true;
    if (next > bytes.length) return undefined;
    seen += 1;
    at = next;
  }
  return seen === entriesOnDisk ? false : undefined;
};

export const zipDeclaresAndroidPackage = async (
  size: number,
  read: PositionalRead,
  probe: AndroidZipProbe = "manifest-or-dex",
): Promise<boolean | undefined> => {
  if (!Number.isSafeInteger(size) || size < ZIP_EOCD_BYTES) return undefined;
  const tailLength = Math.min(size, ZIP_EOCD_BYTES + ZIP_MAX_COMMENT_BYTES);
  const tailStart = size - tailLength;
  const tail = Buffer.from(await read(tailStart, tailLength));
  if (tail.length !== tailLength) return undefined;
  let remaining = ANDROID_ZIP_DIRECTORY_PROBE_BYTES;
  const readDirectory: PositionalRead = async (position, length) => {
    const admitted = Math.min(length, remaining);
    remaining -= admitted;
    return admitted === 0 ? Buffer.alloc(0) : read(position, admitted);
  };
  for (const candidate of zipEndOfCentralDirectoryCandidates(tail)) {
    if (remaining < ZIP_CENTRAL_HEADER.bytes) return undefined;
    const declared = await directoryDeclaresAndroidPackage(
      tailStart,
      candidate,
      readDirectory,
      probe,
    );
    if (declared !== undefined) return declared;
  }
  return undefined;
};
