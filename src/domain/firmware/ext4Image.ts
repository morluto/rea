import { BinaryReader } from "../binaryContainer.js";
import {
  malformedInput,
  truncatedInput,
  unrecognizedInput,
  unsupportedInput,
} from "../parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";

export const EXT4_FORMAT = "ext4" as const;
export const EXT4_ROOT_INODE = 2;

const SUPERBLOCK_OFFSET = 1024;
const SUPERBLOCK_BYTES = 1024;
const SUPERBLOCK_END = SUPERBLOCK_OFFSET + SUPERBLOCK_BYTES;
const RECOGNITION_BYTES = SUPERBLOCK_OFFSET + 0x5a;
const MAGIC = 0xef53;
const ORIGINAL_REVISION = 0;
const ORIGINAL_INODE_BYTES = 128;
const MAXIMUM_BLOCK_SHIFT = 6;

const COMPATIBLE_FEATURES = [
  "dir_prealloc",
  "imagic_inodes",
  "has_journal",
  "ext_attr",
  "resize_inode",
  "dir_index",
  "lazy_bg",
  "exclude_inode",
  "exclude_bitmap",
  "sparse_super2",
  "fast_commit",
  "stable_inodes",
  "orphan_file",
];
const INCOMPATIBLE_FEATURES = [
  "compression",
  "filetype",
  "needs_recovery",
  "journal_dev",
  "meta_bg",
  null,
  "extent",
  "64bit",
  "mmp",
  "flex_bg",
  "ea_inode",
  null,
  "dirdata",
  "metadata_csum_seed",
  "large_dir",
  "inline_data",
  "encrypt",
  "casefold",
];
const READ_ONLY_FEATURES = [
  "sparse_super",
  "large_file",
  "btree_dir",
  "huge_file",
  "uninit_bg",
  "dir_nlink",
  "extra_isize",
  null,
  "quota",
  "bigalloc",
  "metadata_csum",
  "replica",
  "read-only",
  "project",
  "shared_blocks",
  "verity",
  "orphan_present",
];
const UNREADABLE_FEATURES = new Set(["compression", "journal_dev", "dirdata"]);

const featureNames = (
  bits: number,
  names: readonly (string | null)[],
  group: string,
): { readonly known: string[]; readonly unknown: string[] } => {
  const known: string[] = [];
  const unknown: string[] = [];
  for (let bit = 0; bit < 32; bit += 1) {
    if (((bits >>> bit) & 1) === 0) continue;
    const name = names[bit];
    if (typeof name === "string") known.push(name);
    else unknown.push(`${group}-bit-${String(bit)}`);
  }
  return { known, unknown };
};

export interface Ext4Superblock {
  readonly blockSize: number;
  readonly blockCount: number;
  readonly firstDataBlock: number;
  readonly blocksPerGroup: number;
  readonly inodeCount: number;
  readonly inodesPerGroup: number;
  readonly inodeBytes: number;
  readonly descriptorBytes: number;
  readonly firstMetaGroup: number;
  readonly backupGroups: readonly [number, number];
  readonly state: number;
  readonly features: ReadonlySet<string>;
  readonly uuid: string;
  readonly volumeName: string | null;
  readonly lastMounted: string | null;
}

const paddedText = (bytes: Buffer): string | null => {
  const end = bytes.indexOf(0);
  return decodeUtf8PreservingBomOrNull(
    end < 0 ? bytes : bytes.subarray(0, end),
  );
};

const powerOfTwo = (value: number): boolean =>
  value > 0 && (value & (value - 1)) === 0;

export const ext4Fields = (bytes: Buffer): BinaryReader =>
  new BinaryReader(bytes, true, EXT4_FORMAT);

export const hasExt4Superblock = (
  prefix: Buffer,
  fileSize: number,
): boolean => {
  if (fileSize < RECOGNITION_BYTES || prefix.length < RECOGNITION_BYTES)
    return false;
  const bytes = ext4Fields(prefix.subarray(SUPERBLOCK_OFFSET));
  if (bytes.u16(0x38) !== MAGIC) return false;
  const shift = bytes.u32(0x18);
  const revision = bytes.u32(0x4c);
  const inodeBytes = bytes.u16(0x58);
  return (
    shift <= MAXIMUM_BLOCK_SHIFT &&
    revision <= 1 &&
    bytes.u32(0) > 0 &&
    bytes.u32(0x14) <= 1 &&
    bytes.u32(0x20) > 0 &&
    bytes.u32(0x28) > 0 &&
    (revision === ORIGINAL_REVISION ||
      (powerOfTwo(inodeBytes) &&
        inodeBytes >= ORIGINAL_INODE_BYTES &&
        inodeBytes <= 1024 << shift))
  );
};

export const ext4Malformed = (detail: string, offset: number, field: string) =>
  malformedInput(EXT4_FORMAT, `ext4 image is malformed: ${detail}`, {
    offset,
    field,
  });

export const ext4Unsupported = (
  detail: string,
  offset: number,
  field: string,
) =>
  unsupportedInput(EXT4_FORMAT, detail, {
    offset,
    field,
    undecodedContent: true,
  });

const readFeatures = (bytes: BinaryReader): ReadonlySet<string> => {
  const compatible = featureNames(
    bytes.u32(0x5c),
    COMPATIBLE_FEATURES,
    "compatible",
  );
  const incompatible = featureNames(
    bytes.u32(0x60),
    INCOMPATIBLE_FEATURES,
    "incompatible",
  );
  const readOnly = featureNames(
    bytes.u32(0x64),
    READ_ONLY_FEATURES,
    "read-only-compatible",
  );
  const unreadable = [
    ...incompatible.known.filter((name) => UNREADABLE_FEATURES.has(name)),
    ...incompatible.unknown,
  ];
  if (unreadable.length > 0)
    throw ext4Unsupported(
      `This ext4 image uses features this reader does not support: ${unreadable.join(", ")}`,
      SUPERBLOCK_OFFSET + 0x60,
      "s_feature_incompat",
    );
  return new Set([
    ...compatible.known,
    ...compatible.unknown,
    ...incompatible.known,
    ...readOnly.known,
    ...readOnly.unknown,
  ]);
};

export const readExt4Superblock = async (
  fileSize: number,
  read: (offset: number, length: number) => Promise<Buffer>,
): Promise<Ext4Superblock> => {
  const prefix = await read(0, Math.min(fileSize, SUPERBLOCK_END));
  if (!hasExt4Superblock(prefix, fileSize))
    throw unrecognizedInput(
      EXT4_FORMAT,
      "Input has no ext2, ext3 or ext4 superblock at byte 1024",
      { offset: SUPERBLOCK_OFFSET, field: "superblock" },
    );
  if (fileSize < SUPERBLOCK_END)
    throw truncatedInput(
      EXT4_FORMAT,
      `ext4 superblock ends at byte ${String(SUPERBLOCK_END)} but only ${String(fileSize)} bytes are available`,
      {
        offset: SUPERBLOCK_OFFSET,
        field: "superblock",
        extent: { availableBytes: fileSize, requiredBytes: SUPERBLOCK_END },
      },
    );
  const bytes = ext4Fields(prefix.subarray(SUPERBLOCK_OFFSET));
  const revision = bytes.u32(0x4c);
  const dynamic = revision !== ORIGINAL_REVISION;
  const features = dynamic ? readFeatures(bytes) : new Set<string>();
  const wide = features.has("64bit");
  const blockSize = 1024 << bytes.u32(0x18);
  const blockCount = bytes.u32(4) + (wide ? bytes.u32(0x150) * 2 ** 32 : 0);
  const firstDataBlock = bytes.u32(0x14);
  if (
    blockCount <= firstDataBlock ||
    !Number.isSafeInteger(blockCount * blockSize)
  )
    throw ext4Malformed(
      `the superblock declares ${String(blockCount)} blocks`,
      SUPERBLOCK_OFFSET + 4,
      "s_blocks_count",
    );
  const descriptorBytes = wide ? bytes.u16(0xfe) : 32;
  if (
    !powerOfTwo(descriptorBytes) ||
    descriptorBytes < (wide ? 64 : 32) ||
    descriptorBytes > blockSize
  )
    throw ext4Malformed(
      `the group descriptor size is ${String(descriptorBytes)} bytes`,
      SUPERBLOCK_OFFSET + 0xfe,
      "s_desc_size",
    );
  return {
    blockSize,
    blockCount,
    firstDataBlock,
    blocksPerGroup: bytes.u32(0x20),
    inodeCount: bytes.u32(0),
    inodesPerGroup: bytes.u32(0x28),
    inodeBytes: dynamic ? bytes.u16(0x58) : ORIGINAL_INODE_BYTES,
    descriptorBytes,
    firstMetaGroup: bytes.u32(0x104),
    backupGroups: [bytes.u32(0x24c), bytes.u32(0x250)],
    state: bytes.u16(0x3a),
    features,
    uuid: bytes.bytes
      .toString("hex", 0x68, 0x78)
      .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, "$1-$2-$3-$4-$5"),
    volumeName: paddedText(bytes.bytes.subarray(0x78, 0x88)),
    lastMounted: paddedText(bytes.bytes.subarray(0x88, 0xc8)),
  };
};

const powerOf = (value: number, base: number): boolean => {
  let power = base;
  while (power < value) power *= base;
  return power === value;
};

const groupHasSuperblock = (
  { features, backupGroups }: Ext4Superblock,
  group: number,
): boolean => {
  if (group === 0) return true;
  if (features.has("sparse_super2")) return backupGroups.includes(group);
  if (group === 1 || !features.has("sparse_super")) return true;
  return [3, 5, 7].some((base) => powerOf(group, base));
};

export const ext4DescriptorOffset = (
  superblock: Ext4Superblock,
  group: number,
): number => {
  const { blockSize, descriptorBytes, firstDataBlock, blocksPerGroup } =
    superblock;
  const perBlock = blockSize / descriptorBytes;
  const index = Math.floor(group / perBlock);
  const within = (group % perBlock) * descriptorBytes;
  if (!superblock.features.has("meta_bg") || index < superblock.firstMetaGroup)
    return (firstDataBlock + 1 + index) * blockSize + within;
  const first = index * perBlock;
  const reserved =
    (groupHasSuperblock(superblock, first) ? 1 : 0) +
    (blockSize === 1024 && index === 0 && firstDataBlock === 0 ? 1 : 0);
  return (
    (firstDataBlock + first * blocksPerGroup + reserved) * blockSize + within
  );
};

export type Ext4NodeType =
  | "fifo"
  | "character-device"
  | "directory"
  | "block-device"
  | "file"
  | "symlink"
  | "socket";

const NODE_TYPES: Readonly<Record<number, Ext4NodeType>> = {
  0x1: "fifo",
  0x2: "character-device",
  0x4: "directory",
  0x6: "block-device",
  0x8: "file",
  0xa: "symlink",
  0xc: "socket",
};

const FLAG_ENCRYPTED = 0x800;
const FLAG_EXTENTS = 0x80000;
const FLAG_INLINE_DATA = 0x10000000;
export const EXT4_INLINE_MAP_BYTES = 60;

export interface Ext4Inode {
  readonly number: number;
  readonly offset: number;
  readonly type: Ext4NodeType;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly size: number;
  readonly links: number;
  readonly modified: number;
  readonly encrypted: boolean;
  readonly usesExtents: boolean;
  readonly inlineData: boolean;
  readonly storesTargetInline: boolean;
  readonly map: Buffer;
}

export const parseExt4Inode = (
  stored: Buffer,
  number: number,
  offset: number,
  { blockSize, features }: Ext4Superblock,
): Ext4Inode => {
  const bytes = ext4Fields(stored);
  const mode = bytes.u16(0);
  const type = NODE_TYPES[mode >>> 12];
  if (type === undefined)
    throw ext4Malformed(
      `inode ${String(number)} has mode 0x${mode.toString(16)}, which names no file type`,
      offset,
      "i_mode",
    );
  const highSize =
    type === "file" || features.has("large_dir")
      ? bytes.u32(0x6c) * 2 ** 32
      : 0;
  const size = bytes.u32(4) + highSize;
  if (!Number.isSafeInteger(size))
    throw ext4Malformed(
      `inode ${String(number)} has a size beyond a safe file offset`,
      offset + 0x6c,
      "i_size",
    );
  const flags = bytes.u32(0x20);
  const usesExtents = (flags & FLAG_EXTENTS) !== 0;
  const inlineData = (flags & FLAG_INLINE_DATA) !== 0;
  const sectors = bytes.u32(0x1c) + bytes.u16(0x74) * 2 ** 32;
  const attributeSectors =
    bytes.u32(0x68) + bytes.u16(0x76) === 0 ? 0 : blockSize / 512;
  const epoch =
    stored.length >= 0x8c && bytes.u16(0x80) >= 0x0c ? bytes.u32(0x88) & 3 : 0;
  return {
    number,
    offset,
    type,
    mode: mode & 0o7777,
    uid: bytes.u16(2) + bytes.u16(0x78) * 0x10000,
    gid: bytes.u16(0x18) + bytes.u16(0x7a) * 0x10000,
    size,
    links: bytes.u16(0x1a),
    modified: bytes.i32(0x10) + epoch * 2 ** 32,
    encrypted: (flags & FLAG_ENCRYPTED) !== 0,
    usesExtents,
    inlineData,
    storesTargetInline:
      type === "symlink" &&
      size < EXT4_INLINE_MAP_BYTES &&
      !usesExtents &&
      !inlineData &&
      sectors <= attributeSectors,
    map: Buffer.from(stored.subarray(0x28, 0x28 + EXT4_INLINE_MAP_BYTES)),
  };
};

export interface Ext4DirectoryEntry {
  readonly inode: number;
  readonly name: Buffer;
  readonly offset: number;
}

const DIRECTORY_ENTRY_HEADER_BYTES = 8;

export function* ext4DirectoryEntries(
  block: Buffer,
  blockOffset: number,
  features: ReadonlySet<string>,
): Generator<Ext4DirectoryEntry> {
  const typed = features.has("filetype");
  const fields = ext4Fields(block);
  let at = 0;
  while (at < block.length) {
    const offset = blockOffset + at;
    const available = block.length - at;
    const stored =
      available < DIRECTORY_ENTRY_HEADER_BYTES ? 0 : fields.u16(at + 4);
    const recordBytes =
      block.length === 0x10000 && (stored === 0xffff || stored === 0)
        ? 0x10000
        : stored;
    if (
      recordBytes < DIRECTORY_ENTRY_HEADER_BYTES ||
      recordBytes % 4 !== 0 ||
      recordBytes > available
    )
      throw ext4Malformed(
        `the directory record at byte ${String(offset)} has length ${String(stored)}`,
        offset + 4,
        "rec_len",
      );
    const inode = fields.u32(at);
    const nameBytes = typed ? fields.u8(at + 6) : fields.u16(at + 6);
    if (inode !== 0) {
      if (
        nameBytes === 0 ||
        nameBytes > recordBytes - DIRECTORY_ENTRY_HEADER_BYTES
      )
        throw ext4Malformed(
          `the directory record at byte ${String(offset)} has name length ${String(nameBytes)}`,
          offset + 6,
          "name_len",
        );
      const start = at + DIRECTORY_ENTRY_HEADER_BYTES;
      yield { inode, name: block.subarray(start, start + nameBytes), offset };
    }
    at += recordBytes;
  }
}
