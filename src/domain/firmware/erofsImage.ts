import { BinaryReader } from "../binaryContainer.js";
import { NonzeroByteCounts } from "../nonzeroByteCounts.js";
import {
  filesystemFeatureNames,
  filesystemNodeType,
  filesystemUuid,
  paddedFilesystemText,
  type FilesystemImageNode,
  type FilesystemImageRecord,
} from "../filesystemImage.js";
import {
  malformedInput,
  truncatedInput,
  unrecognizedInput,
  unsupportedInput,
} from "../parseFailure.js";

export const EROFS_FORMAT = "erofs" as const;

const SUPERBLOCK_OFFSET = 1024;
const SUPERBLOCK_BYTES = 128;
const SUPERBLOCK_END = SUPERBLOCK_OFFSET + SUPERBLOCK_BYTES;
const RECOGNITION_BYTES = SUPERBLOCK_OFFSET + 13;
const MAGIC = 0xe0f5e1e2;
const MINIMUM_BLOCK_BITS = 9;
const MAXIMUM_BLOCK_BITS = 16;
const INODE_SLOT_BYTES = 32;
const COMPACT_INODE_BYTES = 32;
const EXTENDED_INODE_BYTES = 64;
const DIRECTORY_RECORD_BYTES = 12;
const LONGEST_NAME_BYTES = 255;
const INODE_FORMAT_BITS = 0x1f;
export const EROFS_NO_ADDRESS = 0xffff_ffff;

const COMPATIBLE_FEATURES = [
  "sb_checksum",
  "mtime",
  "xattr_filter",
  "shared_ea_in_metabox",
  "plain_xattr_prefix",
  "ishare_xattrs",
];
const INCOMPATIBLE_FEATURES = [
  "lz4_0padding",
  "compression_configs",
  "chunked_file",
  "device_table_or_second_algorithm",
  "ztailpacking",
  "fragments_or_dedupe",
  "xattr_prefixes",
  "48bit",
  "metabox",
];
const UNREADABLE_FEATURES = new Set(["48bit", "metabox"]);
export const EROFS_ALGORITHMS = ["lz4", "lzma", "deflate", "zstd"] as const;
export type ErofsAlgorithm = (typeof EROFS_ALGORITHMS)[number];

export const EROFS_LAYOUT = {
  flat: 0,
  compressedFull: 1,
  flatInline: 2,
  compressedCompact: 3,
  chunked: 4,
} as const;

export interface ErofsSuperblock {
  readonly blockBits: number;
  readonly blockSize: number;
  readonly blockCount: number;
  readonly inodeCount: number;
  readonly rootInode: number;
  readonly packedInode: number;
  readonly metadataOffset: number;
  readonly epoch: number;
  readonly extraDevices: number;
  readonly algorithms: {
    readonly bits: number;
    readonly known: readonly string[];
    readonly unknown: readonly string[];
  };
  readonly features: ReadonlySet<string>;
  readonly uuid: string;
  readonly volumeName: string | null;
  readonly reservedBytes: {
    readonly count: number;
    readonly firstOffset: number;
  } | null;
}

export const erofsFields = (bytes: Buffer): BinaryReader =>
  new BinaryReader(bytes, true, EROFS_FORMAT);

export const erofsMalformed = (detail: string, offset: number, field: string) =>
  malformedInput(EROFS_FORMAT, `EROFS image is malformed: ${detail}`, {
    offset,
    field,
  });

export const erofsUnsupported = (
  detail: string,
  offset: number,
  field: string,
) =>
  unsupportedInput(EROFS_FORMAT, detail, {
    offset,
    field,
    undecodedContent: true,
  });

export const hasErofsSuperblock = (prefix: Buffer): boolean => {
  if (prefix.length < RECOGNITION_BYTES) return false;
  const bytes = erofsFields(prefix);
  const blockBits = bytes.u8(SUPERBLOCK_OFFSET + 12);
  return (
    bytes.u32(SUPERBLOCK_OFFSET) === MAGIC &&
    blockBits >= MINIMUM_BLOCK_BITS &&
    blockBits <= MAXIMUM_BLOCK_BITS
  );
};

const safeNumber = (value: bigint, offset: number, field: string): number => {
  const number = Number(value);
  if (!Number.isSafeInteger(number))
    throw erofsMalformed(
      `${field} is ${String(value)}, beyond a safe number`,
      offset,
      field,
    );
  return number;
};

const readFeatures = (bytes: BinaryReader): ReadonlySet<string> => {
  const compatible = filesystemFeatureNames(
    bytes.u32(8),
    COMPATIBLE_FEATURES,
    "compatible",
  );
  const incompatible = filesystemFeatureNames(
    bytes.u32(80),
    INCOMPATIBLE_FEATURES,
    "incompatible",
  );
  const unreadable = [
    ...incompatible.known.filter((name) => UNREADABLE_FEATURES.has(name)),
    ...incompatible.unknown,
  ];
  if (unreadable.length > 0)
    throw erofsUnsupported(
      `This EROFS image uses features this reader does not support: ${unreadable.join(", ")}`,
      SUPERBLOCK_OFFSET + 80,
      "feature_incompat",
    );
  return new Set([
    ...compatible.known,
    ...compatible.unknown,
    ...incompatible.known,
  ]);
};

export const readErofsSuperblock = async (
  fileSize: number,
  read: (offset: number, length: number) => Promise<Buffer>,
): Promise<ErofsSuperblock> => {
  const prefix = await read(0, Math.min(fileSize, SUPERBLOCK_END));
  if (!hasErofsSuperblock(prefix))
    throw unrecognizedInput(
      EROFS_FORMAT,
      "Input has no EROFS superblock at byte 1024",
      { offset: SUPERBLOCK_OFFSET, field: "superblock" },
    );
  if (fileSize < SUPERBLOCK_END)
    throw truncatedInput(
      EROFS_FORMAT,
      `EROFS superblock ends at byte ${String(SUPERBLOCK_END)} but only ${String(fileSize)} bytes are available`,
      {
        offset: SUPERBLOCK_OFFSET,
        field: "superblock",
        extent: { availableBytes: fileSize, requiredBytes: SUPERBLOCK_END },
      },
    );
  const bytes = erofsFields(prefix.subarray(SUPERBLOCK_OFFSET));
  const features = readFeatures(bytes);
  if (bytes.u8(90) !== 0)
    throw erofsUnsupported(
      "This EROFS image uses directory blocks larger than its data blocks",
      SUPERBLOCK_OFFSET + 90,
      "dirblkbits",
    );
  const blockBits = bytes.u8(12);
  const blockSize = 2 ** blockBits;
  const algorithmBits = features.has("compression_configs")
    ? bytes.u16(84)
    : features.has("lz4_0padding") || bytes.u16(84) !== 0
      ? 1
      : 0;
  const wide = (at: number, field: string) =>
    safeNumber(bytes.word(at, 64), SUPERBLOCK_OFFSET + at, field);
  const reserved = new NonzeroByteCounts();
  for (const [start, end] of [
    [104, 105],
    [106, 108],
    [120, SUPERBLOCK_BYTES],
  ] as const)
    reserved.observe(
      bytes.bytes.subarray(start, end),
      SUPERBLOCK_OFFSET + start,
    );
  return {
    blockBits,
    blockSize,
    blockCount: bytes.u32(36),
    inodeCount: wide(16, "inos"),
    rootInode: bytes.u16(14),
    packedInode: features.has("fragments_or_dedupe")
      ? wide(96, "packed_nid")
      : 0,
    metadataOffset: bytes.u32(40) * blockSize,
    epoch: wide(24, "epoch"),
    extraDevices: features.has("device_table_or_second_algorithm")
      ? bytes.u16(86)
      : 0,
    algorithms: {
      bits: algorithmBits,
      ...filesystemFeatureNames(algorithmBits, EROFS_ALGORITHMS, "compression"),
    },
    features,
    uuid: filesystemUuid(bytes.bytes.subarray(48, 64)),
    volumeName: paddedFilesystemText(bytes.bytes.subarray(64, 80)),
    reservedBytes:
      reserved.firstNonzero === undefined
        ? null
        : { count: reserved.nonzeroBytes, firstOffset: reserved.firstNonzero },
  };
};

export interface ErofsInode extends FilesystemImageNode {
  readonly layout: number;
  readonly union: number;
  readonly bodyEnd: number;
}

export const erofsInodeOffset = (
  { metadataOffset }: ErofsSuperblock,
  number: number,
): number => {
  const offset = metadataOffset + number * INODE_SLOT_BYTES;
  if (!Number.isSafeInteger(offset))
    throw erofsMalformed(
      `inode ${String(number)} is beyond a safe file offset`,
      0,
      "nid",
    );
  return offset;
};

export const readErofsInode = async (
  superblock: ErofsSuperblock,
  number: number,
  read: (offset: number, length: number, field: string) => Promise<Buffer>,
): Promise<ErofsInode> => {
  const offset = erofsInodeOffset(superblock, number);
  const head = erofsFields(await read(offset, COMPACT_INODE_BYTES, "inode"));
  const format = head.u16(0);
  const layout = (format >>> 1) & 7;
  if ((format & ~INODE_FORMAT_BITS) !== 0 || layout > EROFS_LAYOUT.chunked)
    throw erofsUnsupported(
      `inode ${String(number)} has format 0x${format.toString(16)}, which this reader does not know`,
      offset,
      "i_format",
    );
  const mode = head.u16(4);
  const type = filesystemNodeType(mode);
  if (type === undefined)
    throw erofsMalformed(
      `inode ${String(number)} has mode 0x${mode.toString(16)}, which names no file type`,
      offset + 4,
      "i_mode",
    );
  const attributes = head.u16(2);
  const attributeBytes = attributes === 0 ? 0 : 12 + (attributes - 1) * 4;
  const common = {
    number,
    offset,
    type,
    mode: mode & 0o7777,
    encrypted: false,
    layout,
  };
  if ((format & 1) === 0)
    return {
      ...common,
      uid: head.u16(24),
      gid: head.u16(26),
      size: head.u32(8),
      links: type !== "directory" && (format & 0x10) !== 0 ? 1 : head.u16(6),
      modified: superblock.epoch + head.u32(12),
      union: head.u32(16),
      bodyEnd: offset + COMPACT_INODE_BYTES + attributeBytes,
    };
  const inode = erofsFields(await read(offset, EXTENDED_INODE_BYTES, "inode"));
  return {
    ...common,
    uid: inode.u32(24),
    gid: inode.u32(28),
    size: safeNumber(inode.word(8, 64), offset + 8, "i_size"),
    links: inode.u32(44),
    modified: safeNumber(
      BigInt.asIntN(64, inode.word(32, 64)),
      offset + 32,
      "i_mtime",
    ),
    union: inode.u32(16),
    bodyEnd: offset + EXTENDED_INODE_BYTES + attributeBytes,
  };
};

export function* erofsDirectoryRecords(
  block: Buffer,
  directory: ErofsInode,
): Generator<FilesystemImageRecord> {
  const fields = erofsFields(block);
  const nameOffset = (at: number) =>
    block.length < at + DIRECTORY_RECORD_BYTES ? 0 : fields.u16(at + 8);
  const recordsEnd = nameOffset(0);
  const invalid = (detail: string) =>
    erofsMalformed(
      `directory inode ${String(directory.number)} has ${detail}`,
      directory.offset,
      "dirent",
    );
  if (
    recordsEnd < DIRECTORY_RECORD_BYTES ||
    recordsEnd % DIRECTORY_RECORD_BYTES !== 0 ||
    recordsEnd >= block.length
  )
    throw invalid(`a block whose names start at byte ${String(recordsEnd)}`);
  for (let at = 0; at < recordsEnd; at += DIRECTORY_RECORD_BYTES) {
    const start = nameOffset(at);
    const last = at + DIRECTORY_RECORD_BYTES === recordsEnd;
    const limit = last ? block.length : nameOffset(at + DIRECTORY_RECORD_BYTES);
    const terminator = last ? block.indexOf(0, start) : -1;
    const end = terminator < 0 ? limit : terminator;
    if (
      start < recordsEnd ||
      end <= start ||
      end > block.length ||
      end - start > LONGEST_NAME_BYTES
    )
      throw invalid(
        `a name at bytes ${String(start)} to ${String(end)} of a block`,
      );
    if (fields.u8(at + DIRECTORY_RECORD_BYTES - 1) !== 0)
      throw invalid(
        `a directory entry at byte ${String(at)} with a nonzero reserved byte`,
      );
    yield {
      inode: safeNumber(fields.word(at, 64), directory.offset, "nid"),
      name: block.subarray(start, end),
    };
  }
}
