import { BinaryReader } from "../binaryContainer.js";
import type { PositionalRead } from "../zipPackageFormat.js";

export const UDIF_TRAILER_BYTES = 512;
export const UDIF_TRAILER_SIGNATURE = Buffer.from("koly");
const RAW_PARTITION_BLOCK_BYTES = 512;
const GPT_MIN_HEADER_BYTES = 92;
const GPT_HEADER_SIGNATURE = Buffer.from("EFI PART");
const APPLE_PARTITION_MAP_DRIVER_SIGNATURE = Buffer.from("ER");
const APPLE_PARTITION_MAP_ENTRY_SIGNATURE = Buffer.from("PM");
const GPT_REVISION_1_0 = 0x0001_0000;
const HFS_PLUS_HEADER_OFFSET = 1024;
const HFS_PLUS_HEADER_BYTES = 4;
const HFS_SIGNATURE_BYTES = 2;
const HFS_PLUS_VERSION_OFFSET = HFS_PLUS_HEADER_OFFSET + HFS_SIGNATURE_BYTES;
const HFS_VERSION_BY_SIGNATURE = new Map([
  ["H+", 4],
  ["HX", 5],
]);
const HFS_PLUS_HEADER_END = HFS_PLUS_HEADER_OFFSET + HFS_PLUS_HEADER_BYTES;
const RAW_SIGNATURE_PREFIX_BYTES = HFS_PLUS_HEADER_END;

const gptHeaderTruncation = (prefix: Buffer, fileSize: number) => {
  const start = RAW_PARTITION_BLOCK_BYTES;
  const signatureEnd = start + GPT_HEADER_SIGNATURE.length;
  if (
    !Number.isSafeInteger(fileSize) ||
    fileSize < signatureEnd ||
    fileSize >= start + GPT_MIN_HEADER_BYTES
  )
    return undefined;
  const signature = prefix.subarray(start, signatureEnd);
  if (
    signature.length < GPT_HEADER_SIGNATURE.length ||
    !signature.equals(GPT_HEADER_SIGNATURE)
  )
    return undefined;
  return {
    offset: start,
    field: "header" as const,
    label: "GPT header",
    availableBytes: fileSize - start,
    requiredBytes: GPT_MIN_HEADER_BYTES,
  };
};

const expectedHfsVersion = (prefix: Buffer) =>
  HFS_VERSION_BY_SIGNATURE.get(
    prefix.toString("latin1", HFS_PLUS_HEADER_OFFSET, HFS_PLUS_VERSION_OFFSET),
  );

const hfsPlusHeaderTruncation = (prefix: Buffer, fileSize: number) => {
  const start = HFS_PLUS_HEADER_OFFSET;
  if (
    !Number.isSafeInteger(fileSize) ||
    fileSize < HFS_PLUS_VERSION_OFFSET ||
    fileSize >= HFS_PLUS_HEADER_END
  )
    return undefined;
  const expectedVersion = expectedHfsVersion(prefix);
  const versionHighByte = prefix[HFS_PLUS_VERSION_OFFSET];
  if (
    expectedVersion === undefined ||
    (versionHighByte !== undefined && versionHighByte !== expectedVersion >>> 8)
  )
    return undefined;
  return {
    offset: start,
    field: "header" as const,
    label: "HFS+ volume header",
    availableBytes: fileSize - start,
    requiredBytes: HFS_PLUS_HEADER_BYTES,
  };
};

const hasApplePartitionMapDriver = (prefix: Buffer): boolean =>
  prefix
    .subarray(0, APPLE_PARTITION_MAP_DRIVER_SIGNATURE.length)
    .equals(APPLE_PARTITION_MAP_DRIVER_SIGNATURE);

export const rawDiskImageHeaderTruncation = (
  prefix: Buffer,
  fileSize: number,
) => {
  const start = RAW_PARTITION_BLOCK_BYTES;
  if (
    fileSize === start + 1 &&
    hasApplePartitionMapDriver(prefix) &&
    prefix[start] === APPLE_PARTITION_MAP_ENTRY_SIGNATURE[0]
  )
    return {
      offset: start,
      field: "header" as const,
      label: "Apple partition map signature",
      availableBytes: 1,
      requiredBytes: APPLE_PARTITION_MAP_ENTRY_SIGNATURE.length,
    };
  return (
    gptHeaderTruncation(prefix, fileSize) ??
    hfsPlusHeaderTruncation(prefix, fileSize)
  );
};

export const hasDiskImageSignature = async (
  size: number,
  read: PositionalRead,
): Promise<boolean> => {
  if (!Number.isSafeInteger(size) || size <= 0) return false;
  if (size >= UDIF_TRAILER_BYTES) {
    const trailer = await read(
      size - UDIF_TRAILER_BYTES,
      UDIF_TRAILER_SIGNATURE.length,
    );
    if (Buffer.from(trailer).equals(UDIF_TRAILER_SIGNATURE)) return true;
  }
  return hasRawDiskImageSignature(
    Buffer.from(await read(0, Math.min(size, RAW_SIGNATURE_PREFIX_BYTES))),
  );
};

const hasRawDiskImageSignature = (prefix: Buffer): boolean =>
  hasGptHeader(prefix) ||
  hasApplePartitionMap(prefix) ||
  hasMbrPartitionTable(prefix) ||
  hasHfsPlusVolumeHeader(prefix);

const hasGptHeader = (prefix: Buffer): boolean => {
  const header = prefix.subarray(RAW_PARTITION_BLOCK_BYTES);
  if (header.length < GPT_MIN_HEADER_BYTES) return false;
  if (!header.subarray(0, 8).equals(GPT_HEADER_SIGNATURE)) return false;
  const reader = new BinaryReader(header, true, "GPT");
  const headerSize = reader.u32(12);
  return (
    reader.u32(8) === GPT_REVISION_1_0 &&
    headerSize >= GPT_MIN_HEADER_BYTES &&
    headerSize <= RAW_PARTITION_BLOCK_BYTES &&
    headerSize <= header.length
  );
};

const hasApplePartitionMap = (prefix: Buffer): boolean =>
  hasApplePartitionMapDriver(prefix) &&
  prefix
    .subarray(
      RAW_PARTITION_BLOCK_BYTES,
      RAW_PARTITION_BLOCK_BYTES + APPLE_PARTITION_MAP_ENTRY_SIGNATURE.length,
    )
    .equals(APPLE_PARTITION_MAP_ENTRY_SIGNATURE);

const hasMbrPartitionTable = (prefix: Buffer): boolean => {
  if (prefix.length < 512 || prefix[510] !== 0x55 || prefix[511] !== 0xaa)
    return false;
  const reader = new BinaryReader(prefix, true, "MBR");
  let used = false;
  for (let entry = 446; entry < 510; entry += 16) {
    const status = prefix[entry];
    if (status !== 0x00 && status !== 0x80) return false;
    used ||= prefix[entry + 4] !== 0 && reader.u32(entry + 12) !== 0;
  }
  return used;
};

const hasHfsPlusVolumeHeader = (prefix: Buffer): boolean => {
  if (prefix.length < HFS_PLUS_HEADER_END) return false;
  const version = new BinaryReader(prefix, false, "HFS").u16(
    HFS_PLUS_VERSION_OFFSET,
  );
  return expectedHfsVersion(prefix) === version;
};
