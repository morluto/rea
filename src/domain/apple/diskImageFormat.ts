import { BinaryReader } from "../binaryContainer.js";
import type { PositionalRead } from "../zipPackageFormat.js";

const UDIF_TRAILER_BYTES = 512;
const UDIF_TRAILER_SIGNATURE = Buffer.from("koly");
const GPT_BLOCK_BYTES = 512;
const GPT_MIN_HEADER_BYTES = 92;
const GPT_HEADER_SIGNATURE = Buffer.from("EFI PART");
const APPLE_PARTITION_MAP_SIGNATURE = "ER";
const APPLE_PARTITION_MAP_ENTRY_SIGNATURE = "PM";
const GPT_REVISION_1_0 = 0x0001_0000;
const HFS_PLUS_HEADER_END = 1028;
const RAW_SIGNATURE_PREFIX_BYTES = HFS_PLUS_HEADER_END;

export const gptHeaderTruncation = (prefix: Buffer, fileSize: number) => {
  const start = GPT_BLOCK_BYTES;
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

export const applePartitionMapHeaderTruncation = (
  prefix: Buffer,
  fileSize: number,
) => {
  const start = GPT_BLOCK_BYTES;
  if (
    fileSize !== start + 1 ||
    prefix.length <= start ||
    prefix.toString("latin1", 0, 2) !== APPLE_PARTITION_MAP_SIGNATURE ||
    prefix[start] !== APPLE_PARTITION_MAP_ENTRY_SIGNATURE.charCodeAt(0)
  )
    return undefined;
  return {
    offset: start,
    field: "header" as const,
    label: "Apple partition map signature",
    availableBytes: 1,
    requiredBytes: APPLE_PARTITION_MAP_ENTRY_SIGNATURE.length,
  };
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
  const header = prefix.subarray(GPT_BLOCK_BYTES);
  if (header.length < GPT_MIN_HEADER_BYTES) return false;
  if (!header.subarray(0, 8).equals(GPT_HEADER_SIGNATURE)) return false;
  const reader = new BinaryReader(header, true, "GPT");
  const headerSize = reader.u32(12);
  return (
    reader.u32(8) === GPT_REVISION_1_0 &&
    headerSize >= GPT_MIN_HEADER_BYTES &&
    headerSize <= GPT_BLOCK_BYTES &&
    headerSize <= header.length
  );
};

const hasApplePartitionMap = (prefix: Buffer): boolean =>
  prefix.length >= 514 &&
  prefix[0] === 0x45 &&
  prefix[1] === 0x52 &&
  prefix[512] === 0x50 &&
  prefix[513] === 0x4d;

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
  if (prefix.length < HFS_PLUS_HEADER_END || prefix[1024] !== 0x48)
    return false;
  const version = new BinaryReader(prefix, false, "HFS").u16(1026);
  return (
    (prefix[1025] === 0x2b && version === 4) ||
    (prefix[1025] === 0x58 && version === 5)
  );
};
