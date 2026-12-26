import { BinaryReader } from "../binaryContainer.js";
import {
  malformedInput,
  truncatedInput,
  unrecognizedInput,
  unsupportedInput,
} from "../parseFailure.js";

export const PDB_FORMAT = "pdb";
export const MSF_SUPERBLOCK_BYTES = 56;
export const MSF_BLOCK_SIZES = [512, 1024, 2048, 4096] as const;
export type MsfBlockSize = (typeof MSF_BLOCK_SIZES)[number];

const LARGE_BLOCK_SIZES: readonly number[] = [8192, 16384, 32768];
export const MSF_7_MAGIC = Buffer.from(
  "Microsoft C/C++ MSF 7.00\r\n\x1aDS\0\0\0",
  "latin1",
);
export const MSF_2_MAGIC = Buffer.from(
  "Microsoft C/C++ program database 2.00\r\n\x1aJG",
  "latin1",
);
export const PORTABLE_PDB_MAGIC = Buffer.from("BSJB", "latin1");

export const MSF_INDEX_BYTES = 4;

export interface MsfSuperblock {
  readonly blockSize: MsfBlockSize;
  readonly freeBlockMapBlock: 1 | 2;
  readonly blockCount: number;
  readonly directoryBytes: number;
  readonly blockMapBlock: number;
}

const startsWith = (bytes: Buffer, magic: Buffer): boolean =>
  bytes.length >= magic.length && bytes.subarray(0, magic.length).equals(magic);

const admitMagic = (prefix: Buffer, fileSize: number): void => {
  if (startsWith(prefix, MSF_7_MAGIC)) return;
  if (startsWith(prefix, MSF_2_MAGIC))
    throw unsupportedInput(
      PDB_FORMAT,
      "The file is an MSF 2.00 (JG) program database. Only MSF 7.00 is read.",
      { offset: 0, field: "magic", undecodedContent: true },
    );
  if (startsWith(prefix, PORTABLE_PDB_MAGIC))
    throw unsupportedInput(
      PDB_FORMAT,
      "The file starts with ECMA-335 metadata (BSJB), as a Portable PDB does. It has no MSF container.",
      { offset: 0, field: "magic", undecodedContent: true },
    );
  if (
    prefix.length > 0 &&
    fileSize < MSF_7_MAGIC.length &&
    prefix.equals(MSF_7_MAGIC.subarray(0, prefix.length))
  )
    throw truncatedSuperblock(fileSize);
  throw unrecognizedInput(
    PDB_FORMAT,
    "The file does not start with the MSF 7.00 signature.",
    { offset: 0, field: "magic" },
  );
};

const truncatedSuperblock = (fileSize: number) =>
  truncatedInput(PDB_FORMAT, "The MSF superblock is truncated.", {
    offset: 0,
    field: "superblock",
    extent: { availableBytes: fileSize, requiredBytes: MSF_SUPERBLOCK_BYTES },
  });

const admitBlockSize = (value: number): MsfBlockSize => {
  const admitted = MSF_BLOCK_SIZES.find((size) => size === value);
  if (admitted !== undefined) return admitted;
  const site = { offset: 32, field: "BlockSize" };
  if (LARGE_BLOCK_SIZES.includes(value))
    throw unsupportedInput(
      PDB_FORMAT,
      `MSF block size ${String(value)} is a large-page layout. Block sizes 512, 1024, 2048 and 4096 are read.`,
      { ...site, undecodedContent: true },
    );
  throw malformedInput(
    PDB_FORMAT,
    `MSF block size ${String(value)} is not a defined block size.`,
    site,
  );
};

export const msfBlocksFor = (bytes: number, blockSize: number): number =>
  Math.ceil(bytes / blockSize);

export const parseMsfSuperblock = (
  prefix: Buffer,
  fileSize: number,
): MsfSuperblock => {
  admitMagic(prefix, fileSize);
  if (fileSize < MSF_SUPERBLOCK_BYTES) throw truncatedSuperblock(fileSize);
  const reader = new BinaryReader(prefix, true, PDB_FORMAT);
  const blockSize = admitBlockSize(reader.u32(32));
  const freeBlockMapBlock = reader.u32(36);
  if (freeBlockMapBlock !== 1 && freeBlockMapBlock !== 2)
    throw malformedInput(
      PDB_FORMAT,
      `MSF free block map is at block ${String(freeBlockMapBlock)}; only blocks 1 and 2 hold it.`,
      { offset: 36, field: "FreeBlockMapBlock" },
    );
  const blockCount = reader.u32(40);
  const requiredBytes = blockCount * blockSize;
  if (requiredBytes > fileSize)
    throw truncatedInput(
      PDB_FORMAT,
      `MSF declares ${String(blockCount)} blocks of ${String(blockSize)} bytes, more than the file holds.`,
      {
        offset: 40,
        field: "NumBlocks",
        extent: { availableBytes: fileSize, requiredBytes },
      },
    );
  const directoryBytes = reader.u32(44);
  if (directoryBytes === 0 || directoryBytes % MSF_INDEX_BYTES !== 0)
    throw malformedInput(
      PDB_FORMAT,
      `MSF stream directory size ${String(directoryBytes)} is not a positive multiple of 4 bytes.`,
      { offset: 44, field: "NumDirectoryBytes" },
    );
  if (msfBlocksFor(directoryBytes, blockSize) > blockSize / MSF_INDEX_BYTES)
    throw malformedInput(
      PDB_FORMAT,
      `MSF stream directory of ${String(directoryBytes)} bytes needs more block indexes than its one-block map holds.`,
      { offset: 44, field: "NumDirectoryBytes" },
    );
  return {
    blockSize,
    freeBlockMapBlock,
    blockCount,
    directoryBytes,
    blockMapBlock: reader.u32(52),
  };
};
