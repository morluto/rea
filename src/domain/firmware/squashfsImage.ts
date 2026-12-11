import { setImmediate } from "node:timers/promises";

import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
  truncatedInput,
  unsupportedInput,
} from "../parseFailure.js";
import { BinaryReader } from "../binaryContainer.js";
import { Budget } from "../budget.js";
import { err, ok, type Result } from "../result.js";
import { isStrictUtf8 } from "../strictUtf8.js";
import {
  decompressSquashfsBlock,
  SquashfsCompressionError,
  SQUASHFS_ZSTD_WINDOW_MAX_BYTES,
  type SquashfsStoredCompressor,
} from "./squashfsCompression.js";

/**
 * SquashFS 4.0 little-endian, as in Linux `squashfs_fs.h`. The superblock is
 * 96 bytes. Metadata is a stream of 8 KiB blocks with a 16-bit header.
 * Directory `file_size` counts the stored listing plus 3 for the synthetic
 * `.` and `..` entries the table does not contain.
 */
const FORMAT = "squashfs";
export const SQUASHFS_SUPERBLOCK_BYTES = 96;
export const SQUASHFS_METADATA_SIZE = 8192;
const SQUASHFS_INVALID_BLOCK = 0xffff_ffff_ffff_ffffn;
const SQUASHFS_INVALID_FRAG = 0xffff_ffff;
const SQUASHFS_MIN_BLOCK = 4096;
/** Sparse output, which needs no I/O, gives the event loop a turn this often. */
const SQUASHFS_SPARSE_YIELD_BYTES = 1024 * 1024;
const SQUASHFS_MAX_BLOCK = 1024 * 1024;
const FRAGMENTS_PER_BLOCK = SQUASHFS_METADATA_SIZE / 16;
const IDS_PER_BLOCK = SQUASHFS_METADATA_SIZE / 4;

/** Inventory stops at 2^20 inodes, before a hard-link fan-out allocates rows. */
export const SQUASHFS_MAX_INODES = 1_048_576;
/** Iterative walk bound. Real images nest far less deeply than this. */
export const SQUASHFS_MAX_DIRECTORY_DEPTH = 256;
/**
 * Decompressed inode, directory, fragment and id bytes retained while parsing,
 * plus `METADATA_BLOCK_RECORD_BYTES` for each retained block.
 */
export const SQUASHFS_MAX_METADATA_BYTES = 32 * 1024 * 1024;
/**
 * Charged per retained metadata block on top of its decoded bytes, so blocks
 * that decode to a few bytes cannot fill the cache with records the byte
 * allowance barely sees.
 */
const METADATA_BLOCK_RECORD_BYTES = 64;
/**
 * Data-block entries kept across all regular-file inodes (4 bytes each). One
 * 4-byte block-list word can be decoded by many inodes whose records overlap,
 * so the total is bounded rather than the metadata it came from.
 */
export const SQUASHFS_MAX_DATA_BLOCKS = 8 * 1024 * 1024;
/**
 * UTF-8 bytes of every full entry path the inventory retains, plus the hex
 * spelling of the stored bytes of each path that is not UTF-8.
 */
export const SQUASHFS_MAX_PATH_BYTES = 64 * 1024 * 1024;
/**
 * Longest single symlink target accepted: the Linux driver refuses a target
 * longer than one page, and 64 KiB covers the page sizes it commonly runs with.
 */
const SQUASHFS_MAX_SYMLINK_TARGET_LENGTH = 64 * 1024;
/**
 * Symlink target bytes retained: each target as read, and for each name that
 * reaches it, the text and hex spellings the inventory projects (up to four
 * bytes per stored byte). Distinct inode records can each hold a 64 KiB target
 * in overlapping metadata the metadata allowance charges only once.
 */
export const SQUASHFS_MAX_SYMLINK_TARGET_BYTES = 64 * 1024 * 1024;

export const SQUASHFS_INODE_COUNT_LIMIT = "SquashFS inode count";
export const SQUASHFS_DIRECTORY_DEPTH_LIMIT = "SquashFS directory depth";
export const SQUASHFS_METADATA_BYTES_LIMIT = "SquashFS metadata bytes";
export const SQUASHFS_DATA_BLOCK_COUNT_LIMIT = "SquashFS data block count";
export const SQUASHFS_PATH_BYTES_LIMIT = "SquashFS path bytes";
export const SQUASHFS_SYMLINK_TARGET_BYTES_LIMIT =
  "SquashFS symlink target bytes";
export const SQUASHFS_ZSTD_WINDOW_LIMIT = "SquashFS zstd window";

export const SQUASHFS_IMAGE_LIMITATIONS = {
  inventoryScope:
    "SquashFS inventory reads a version 4.0 little-endian superblock, the inode and directory tables, the fragment table and the id table. Regular files are streamed from data blocks and fragment tails, including sparse holes. Extended attributes and the export table are not decoded, xz, lzma and lzo images are not inventoried, and nothing is mounted.",
} as const;

/** Names the compressor whose directory tree this reader leaves unread. */
export const squashfsCompressorLimitation = (compressor: string): string =>
  `SquashFS compressor ${compressor} is not decoded; directory inventory is unavailable.`;

const FLAG_NAMES = [
  [0, "uncompressed-inodes"],
  [1, "uncompressed-data"],
  [2, "check"],
  [3, "uncompressed-fragments"],
  [4, "no-fragments"],
  [5, "always-fragments"],
  [6, "duplicates"],
  [7, "exportable"],
  [8, "uncompressed-xattrs"],
  [9, "no-xattrs"],
  [10, "compressor-options"],
] as const;

const COMPRESSORS = [
  "unknown",
  "gzip",
  "lzma",
  "lzo",
  "xz",
  "lz4",
  "zstd",
] as const;
export type SquashfsCompressorName = (typeof COMPRESSORS)[number];

const DECODED_COMPRESSORS = new Set<SquashfsCompressorName>([
  "gzip",
  "lz4",
  "zstd",
]);

export type SquashfsEntryKind =
  | "directory"
  | "file"
  | "symlink"
  | "block-device"
  | "char-device"
  | "fifo"
  | "socket";

/** One data block of a regular file, as `squashfsDataBlocks` derives it. */
export interface SquashfsDataBlock {
  readonly offset: number;
  readonly storedSize: number;
  readonly uncompressed: boolean;
  readonly expectedSize: number;
  readonly sparse: boolean;
}

export interface SquashfsFragmentTail {
  readonly offset: number;
  readonly storedSize: number;
  readonly uncompressed: boolean;
  /** Byte offset of this tail inside the decompressed fragment block. */
  readonly dataOffset: number;
  readonly size: number;
}

/** Low 24 bits of a data or fragment block-size word: the stored byte length. */
const SQUASHFS_BLOCK_STORED_SIZE_MASK = 0x00ff_ffff;
/** Bit 24 of a data or fragment block-size word: the block is stored uncompressed. */
const SQUASHFS_BLOCK_UNCOMPRESSED_BIT = 0x0100_0000;

/** Stored byte length a block-size word declares; zero marks a sparse data block. */
const squashfsBlockStoredSize = (word: number): number =>
  word & SQUASHFS_BLOCK_STORED_SIZE_MASK;

/** Whether a block-size word declares its block stored without compression. */
const squashfsBlockIsUncompressed = (word: number): boolean =>
  (word & SQUASHFS_BLOCK_UNCOMPRESSED_BIT) !== 0;

/**
 * A regular file's data, kept compact: one on-disk block-size word per data
 * block (stored size in the low 24 bits, bit 24 set when stored uncompressed,
 * zero for a sparse block). `squashfsDataBlocks` expands it.
 */
export interface SquashfsFileContent {
  /** Image offset of the first stored data block. */
  readonly start: number;
  readonly blockWords: Uint32Array;
  /** Words in `blockWords` that mark a sparse block. */
  readonly sparseBlockCount: number;
  /** Decoded length of the last data block; earlier ones are the block size. */
  readonly lastBlockSize: number;
  readonly fragment: SquashfsFragmentTail | null;
}

export interface SquashfsEntry {
  /** Display path; a name that is not UTF-8 is spelled as Latin-1. */
  readonly path: string;
  /**
   * Hex of the stored path bytes, `/`-joined, when any name on the path is
   * not UTF-8; otherwise null and `path` is the exact UTF-8 spelling.
   */
  readonly storedPathHex: string | null;
  readonly inode: number;
  readonly typeCode: number;
  readonly kind: SquashfsEntryKind;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly mtime: number;
  readonly size: number | null;
  readonly linkCount: number;
  readonly nlink: number | null;
  readonly symlink: Buffer | null;
  readonly major: number | null;
  readonly minor: number | null;
  /** Present for regular files. Callers strip it from public inventory rows. */
  readonly content: SquashfsFileContent | null;
}

export interface SquashfsSuperblock {
  readonly magic: "hsqs";
  readonly major: 4;
  readonly minor: 0;
  readonly compressor: SquashfsCompressorName;
  readonly compressorId: number;
  readonly blockSize: number;
  readonly blockLog: number;
  readonly flags: number;
  readonly flagNames: readonly string[];
  readonly unknownFlags: number;
  readonly inodeCount: number;
  readonly fragmentCount: number;
  readonly idCount: number;
  readonly bytesUsed: number;
  readonly mkfsTime: number;
  readonly rootInodeBlock: number;
  readonly rootInodeOffset: number;
  readonly inodeTableStart: number | null;
  readonly directoryTableStart: number | null;
  readonly fragmentTableStart: number | null;
  readonly idTableStart: number | null;
  readonly exportTableStart: number | null;
  readonly xattrTableStart: number | null;
}

export interface SquashfsImage {
  readonly superblock: SquashfsSuperblock;
  readonly entries: readonly SquashfsEntry[];
  readonly inventory: "available" | "unavailable";
  readonly limitations: readonly string[];
  readonly fileCount: number;
  readonly directoryCount: number;
  readonly symlinkCount: number;
  readonly specialCount: number;
}

export type SquashfsParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"unsupported">
  | ParseFailureError<"limit">
  | ParseFailureError<"truncated">;

export type SquashfsRead = (
  offset: number,
  length: number,
) => Promise<Uint8Array>;

/**
 * Supplies a fragment block's decoded bytes. Many files share one fragment
 * block, so a caller can return a block it already decoded instead of calling
 * `decode`, and charge any repeated decode against its work allowance.
 */
export type SquashfsFragmentBlocks = (
  tail: SquashfsFragmentTail,
  decode: () => Promise<Buffer>,
) => Promise<Buffer>;

export interface SquashfsParseOptions {
  readonly checkpoint?: (yieldControl: boolean) => Promise<void>;
  /** Lower ceilings, for tests; defaults are the exported maxima. */
  readonly limits?: {
    readonly maxDataBlocks?: number;
    readonly maxPathBytes?: number;
    readonly maxMetadataBytes?: number;
    readonly maxSymlinkTargetBytes?: number;
  };
}

export type SquashfsRecognition =
  | { readonly state: "recognized" }
  | { readonly state: "refused"; readonly reason: string };

const VENDOR_MAGICS: Readonly<
  Record<string, { readonly endian: "le" | "be"; readonly vendor: string }>
> = {
  hsqs: { endian: "le", vendor: "" },
  sqsh: { endian: "be", vendor: "" },
  hsqt: { endian: "le", vendor: " DD-WRT" },
  tqsh: { endian: "be", vendor: " DD-WRT" },
  shsq: { endian: "le", vendor: " Broadcom" },
  qshs: { endian: "be", vendor: " Broadcom" },
  sqlz: { endian: "le", vendor: " nonstandard lzma" },
  zlqs: { endian: "be", vendor: " nonstandard lzma" },
};

const variantName = (
  vendor: string,
  endian: "le" | "be",
  major?: number,
  minor?: number,
): string => {
  const order = endian === "le" ? "little-endian" : "big-endian";
  return major === undefined
    ? `SquashFS${vendor} ${order}`
    : `SquashFS ${String(major)}.${String(minor)}${vendor} ${order}`;
};

const u16le = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);

const u16be = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);

const u32le = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) |
    ((bytes[offset + 1] ?? 0) << 8) |
    ((bytes[offset + 2] ?? 0) << 16) |
    ((bytes[offset + 3] ?? 0) << 24)) >>>
  0;

/** Block size is a power of two from 4 KiB through 1 MiB, and the log matches. */
export const plausibleSquashfsBlock = (
  blockSize: number,
  blockLog: number,
): boolean =>
  blockSize >= SQUASHFS_MIN_BLOCK &&
  blockSize <= SQUASHFS_MAX_BLOCK &&
  (blockSize & (blockSize - 1)) === 0 &&
  blockLog === Math.log2(blockSize);

const truncatedSuperblock = (fileSize: number): string =>
  `SquashFS superblock is truncated: the file holds ${String(fileSize)} of its ${String(SQUASHFS_SUPERBLOCK_BYTES)} bytes`;

const unsupportedVariant = (name: string): string =>
  `${name} is not supported; this reader supports SquashFS 4.0 little-endian only`;

/**
 * Recognize `hsqs` as SquashFS 4.0 little-endian. Older, big-endian and
 * vendor magics are refused by name. A 4.0 header whose block size is not a
 * supported power of two is refused rather than inventoried.
 */
export const recognizeSquashfsImage = (
  prefix: Uint8Array,
  fileSize: number,
): SquashfsRecognition | undefined => {
  if (prefix.length < 4 || fileSize < 4) return undefined;
  const magic = Buffer.from(prefix.buffer, prefix.byteOffset, 4).toString(
    "latin1",
  );
  const known = VENDOR_MAGICS[magic];
  if (known === undefined) return undefined;
  if (prefix.length < 32 || fileSize < 32) {
    // Only the 4.0 magic is distinctive enough to claim without a version.
    if (magic !== "hsqs") return undefined;
    return fileSize < SQUASHFS_SUPERBLOCK_BYTES
      ? { state: "refused", reason: truncatedSuperblock(fileSize) }
      : { state: "recognized" };
  }
  const major = known.endian === "le" ? u16le(prefix, 28) : u16be(prefix, 28);
  const minor = known.endian === "le" ? u16le(prefix, 30) : u16be(prefix, 30);
  if (major < 1 || major > 4) return undefined;
  if (magic !== "hsqs" || major !== 4 || minor !== 0)
    return {
      state: "refused",
      reason: unsupportedVariant(
        variantName(known.vendor, known.endian, major, minor),
      ),
    };
  if (fileSize < SQUASHFS_SUPERBLOCK_BYTES)
    return { state: "refused", reason: truncatedSuperblock(fileSize) };
  if (
    prefix.length >= SQUASHFS_SUPERBLOCK_BYTES &&
    !plausibleSquashfsBlock(u32le(prefix, 12), u16le(prefix, 22))
  )
    return {
      state: "refused",
      reason:
        "SquashFS 4.0 little-endian block size is not a supported power of two from 4096 to 1048576",
    };
  return { state: "recognized" };
};

const flagFacts = (
  flags: number,
): { readonly names: readonly string[]; readonly unknown: number } => {
  const names: string[] = [];
  let known = 0;
  for (const [bit, name] of FLAG_NAMES) {
    if ((flags & (1 << bit)) !== 0) {
      names.push(name);
      known |= 1 << bit;
    }
  }
  return { names, unknown: flags & ~known & 0xffff };
};

/** Little-endian field reads with range checks, naming this format. */
const le = (bytes: Buffer): BinaryReader =>
  new BinaryReader(bytes, true, FORMAT);

/** One key per inode record: its metadata block and offset inside it. */
const inodeLocation = (block: number, offset: number): number =>
  block * 0x1_0000 + offset;

/** The basic inode type (1-7) of a basic or extended (8-14) type code. */
export const squashfsBasicInodeType = (typeCode: number): number =>
  typeCode > 7 ? typeCode - 7 : typeCode;

const compressorName = (id: number): SquashfsCompressorName =>
  COMPRESSORS[id] ?? "unknown";

const asBuffer = (bytes: Uint8Array): Buffer =>
  Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

interface MetaBlock {
  readonly data: Buffer;
  readonly stored: number;
}

interface FragmentRecord {
  readonly offset: number;
  readonly storedSize: number;
  readonly uncompressed: boolean;
}

interface DirectoryLocation {
  readonly startBlock: number;
  readonly offset: number;
  readonly listingSize: number;
}

interface ParsedInode {
  readonly typeCode: number;
  readonly kind: SquashfsEntryKind;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly mtime: number;
  readonly inode: number;
  readonly nlink: number | null;
  readonly size: number | null;
  readonly symlink: Buffer | null;
  readonly major: number | null;
  readonly minor: number | null;
  readonly content: SquashfsFileContent | null;
  readonly directory: DirectoryLocation | null;
}

interface DirectoryItem {
  readonly name: Buffer;
  readonly typeCode: number;
  readonly inode: number;
  readonly startBlock: number;
  readonly offset: number;
}

interface WalkFrame {
  readonly path: string;
  /** UTF-8 length of `path`. */
  readonly pathBytes: number;
  /** As `SquashfsEntry.storedPathHex`. */
  readonly storedPathHex: string | null;
  readonly depth: number;
  readonly inode: number;
  /** The listing, read one entry at a time so pending rows are not copied. */
  readonly items: AsyncIterator<DirectoryItem>;
}

interface MutableEntry extends SquashfsEntry {
  linkCount: number;
}

/** Decode a SquashFS 4.0 little-endian image into an inventory. */
export const parseSquashfsImage = async (
  fileSize: number,
  read: SquashfsRead,
  options: SquashfsParseOptions = {},
): Promise<Result<SquashfsImage, SquashfsParseError>> => {
  try {
    return ok(await new SquashfsParser(fileSize, read, options).parse());
  } catch (cause) {
    if (cause instanceof ParseFailureError) return err(cause);
    throw cause;
  }
};

class SquashfsParser {
  readonly #fileSize: number;
  readonly #read: SquashfsRead;
  readonly #checkpoint: SquashfsParseOptions["checkpoint"];
  #bytesUsed = 0;
  #blockSize = 0;
  #compressor: SquashfsStoredCompressor = "gzip";
  readonly #metadata: Budget;
  readonly #dataBlocks: Budget;
  readonly #pathBytes: Budget;
  readonly #symlinkBytes: Budget;
  readonly #blocks = new Map<number, MetaBlock>();
  #fragments: readonly FragmentRecord[] = [];
  #ids: readonly number[] = [];

  constructor(
    fileSize: number,
    read: SquashfsRead,
    options: SquashfsParseOptions,
  ) {
    this.#fileSize = fileSize;
    this.#read = read;
    this.#checkpoint = options.checkpoint;
    this.#metadata = new Budget(
      options.limits?.maxMetadataBytes ?? SQUASHFS_MAX_METADATA_BYTES,
    );
    this.#dataBlocks = new Budget(
      options.limits?.maxDataBlocks ?? SQUASHFS_MAX_DATA_BLOCKS,
    );
    this.#pathBytes = new Budget(
      options.limits?.maxPathBytes ?? SQUASHFS_MAX_PATH_BYTES,
    );
    this.#symlinkBytes = new Budget(
      options.limits?.maxSymlinkTargetBytes ??
        SQUASHFS_MAX_SYMLINK_TARGET_BYTES,
    );
  }

  async parse(): Promise<SquashfsImage> {
    const superblock = await this.#superblock();
    this.#bytesUsed = superblock.bytesUsed;
    this.#blockSize = superblock.blockSize;
    const decoded = DECODED_COMPRESSORS.has(superblock.compressor);
    if (!decoded) {
      const name =
        superblock.compressor === "unknown"
          ? `unknown (${String(superblock.compressorId)})`
          : superblock.compressor;
      return {
        superblock,
        entries: [],
        inventory: "unavailable",
        limitations: [squashfsCompressorLimitation(name)],
        fileCount: 0,
        directoryCount: 0,
        symlinkCount: 0,
        specialCount: 0,
      };
    }
    this.#compressor = superblock.compressor as SquashfsStoredCompressor;
    if (superblock.inodeCount > SQUASHFS_MAX_INODES)
      this.#limit(
        SQUASHFS_INODE_COUNT_LIMIT,
        SQUASHFS_MAX_INODES,
        superblock.inodeCount,
        `SquashFS inode count ${String(superblock.inodeCount)} exceeds the ${String(SQUASHFS_MAX_INODES)} allowance`,
      );
    if (superblock.inodeCount < 1)
      this.#malformed("SquashFS superblock declares no inodes");
    if (superblock.idCount < 1)
      this.#malformed("SquashFS superblock declares no id-table entries");
    if (superblock.fragmentCount > superblock.inodeCount)
      this.#malformed(
        `SquashFS fragment count ${String(superblock.fragmentCount)} exceeds its ${String(superblock.inodeCount)} inodes`,
      );
    if (
      superblock.inodeTableStart === null ||
      superblock.directoryTableStart === null ||
      superblock.idTableStart === null
    )
      this.#malformed("SquashFS inode, directory or id table offset is absent");
    this.#ids = await this.#readIndexedU32(
      superblock.idTableStart,
      superblock.idCount,
      IDS_PER_BLOCK,
    );
    this.#fragments =
      superblock.fragmentCount === 0
        ? []
        : await this.#readFragments(
            superblock.fragmentTableStart,
            superblock.fragmentCount,
          );
    const root = await this.#inode(
      superblock.inodeTableStart,
      superblock.rootInodeBlock,
      superblock.rootInodeOffset,
    );
    if (root.kind !== "directory" || root.directory === null)
      this.#malformed("SquashFS root inode is not a directory");
    const entries = await this.#walk(superblock, root);
    let fileCount = 0;
    let directoryCount = 0;
    let symlinkCount = 0;
    let specialCount = 0;
    for (const entry of entries) {
      switch (entry.kind) {
        case "file":
          fileCount += 1;
          break;
        case "directory":
          directoryCount += 1;
          break;
        case "symlink":
          symlinkCount += 1;
          break;
        default:
          specialCount += 1;
      }
    }
    return {
      superblock,
      entries,
      inventory: "available",
      limitations: [],
      fileCount,
      directoryCount,
      symlinkCount,
      specialCount,
    };
  }

  async #superblock(): Promise<SquashfsSuperblock> {
    if (this.#fileSize < SQUASHFS_SUPERBLOCK_BYTES)
      this.#truncated(truncatedSuperblock(this.#fileSize), 0);
    const bytes = await this.#exact(0, SQUASHFS_SUPERBLOCK_BYTES);
    const magic = bytes.toString("latin1", 0, 4);
    const known = VENDOR_MAGICS[magic];
    const endian = known?.endian ?? "le";
    const major = endian === "le" ? u16le(bytes, 28) : u16be(bytes, 28);
    const minor = endian === "le" ? u16le(bytes, 30) : u16be(bytes, 30);
    if (magic !== "hsqs" || major !== 4 || minor !== 0) {
      const name =
        known === undefined
          ? "SquashFS image"
          : variantName(known.vendor, known.endian, major, minor);
      this.#unsupported(unsupportedVariant(name), 0);
    }
    const blockSize = le(bytes).u32(12);
    const blockLog = le(bytes).u16(22);
    if (!plausibleSquashfsBlock(blockSize, blockLog))
      this.#malformed(
        `SquashFS block size ${String(blockSize)} with log ${String(blockLog)} is not a supported power of two from 4096 to 1048576`,
        12,
      );
    const bytesUsed = this.#u64(bytes, 40, "bytes_used");
    if (bytesUsed < SQUASHFS_SUPERBLOCK_BYTES || bytesUsed > this.#fileSize)
      this.#truncated(
        `SquashFS bytes_used ${String(bytesUsed)} does not fit the ${String(this.#fileSize)}-byte image`,
        40,
      );
    const flags = le(bytes).u16(24);
    const flag = flagFacts(flags);
    const compressorId = le(bytes).u16(20);
    const root = this.#u64(bytes, 32, "root_inode");
    return {
      magic: "hsqs",
      major: 4,
      minor: 0,
      compressor: compressorName(compressorId),
      compressorId,
      blockSize,
      blockLog,
      flags,
      flagNames: flag.names,
      unknownFlags: flag.unknown,
      inodeCount: le(bytes).u32(4),
      fragmentCount: le(bytes).u32(16),
      idCount: le(bytes).u16(26),
      bytesUsed,
      mkfsTime: le(bytes).u32(8),
      rootInodeBlock: Math.floor(root / 0x1_0000),
      rootInodeOffset: root % 0x1_0000,
      inodeTableStart: this.#table(bytes, 64, "inode_table_start"),
      directoryTableStart: this.#table(bytes, 72, "directory_table_start"),
      fragmentTableStart: this.#table(bytes, 80, "fragment_table_start"),
      idTableStart: this.#table(bytes, 48, "id_table_start"),
      exportTableStart: this.#table(bytes, 88, "lookup_table_start"),
      xattrTableStart: this.#table(bytes, 56, "xattr_id_table_start"),
    };
  }

  async #walk(
    superblock: SquashfsSuperblock,
    root: ParsedInode,
  ): Promise<readonly SquashfsEntry[]> {
    const inodeTable = superblock.inodeTableStart;
    if (inodeTable === null || root.directory === null)
      this.#malformed("SquashFS root directory is absent");
    const emitted: MutableEntry[] = [];
    // Path identities: the UTF-8 path, or `/` and the stored-byte hex for a
    // path with a name that is not UTF-8. A UTF-8 path never starts with `/`,
    // so two distinct stored names never share an identity.
    const paths = new Set<string>();
    const rootLocation = inodeLocation(
      superblock.rootInodeBlock,
      superblock.rootInodeOffset,
    );
    // Inode records by location, and the one location each number names.
    const cache = new Map<number, ParsedInode>([[rootLocation, root]]);
    const locations = new Map<number, number>([[root.inode, rootLocation]]);
    const names = new Map<number, number>();
    const active = new Set<number>([root.inode]);
    const finished = new Set<number>();
    const stack: WalkFrame[] = [
      {
        path: "",
        pathBytes: 0,
        storedPathHex: null,
        depth: 0,
        inode: root.inode,
        items: this.#directory(superblock, root.directory),
      },
    ];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame === undefined) break;
      const next = await frame.items.next();
      if (next.done === true) {
        active.delete(frame.inode);
        finished.add(frame.inode);
        stack.pop();
        continue;
      }
      const item = next.value;
      if (emitted.length >= SQUASHFS_MAX_INODES)
        this.#limit(
          SQUASHFS_INODE_COUNT_LIMIT,
          SQUASHFS_MAX_INODES,
          emitted.length + 1,
          `SquashFS inode count exceeds the ${String(SQUASHFS_MAX_INODES)} allowance`,
        );
      const { text: name, utf8 } = this.#name(item.name);
      const storedPathHex =
        frame.storedPathHex === null && utf8
          ? null
          : `${
              frame.path.length === 0
                ? ""
                : `${
                    frame.storedPathHex ??
                    Buffer.from(frame.path, "utf8").toString("hex")
                  }2f`
            }${item.name.toString("hex")}`;
      // `paths` and the emitted rows share a UTF-8 path; charge it once. A
      // stored-byte hex is kept by the row and, prefixed, by `paths`.
      const pathBytes =
        (frame.pathBytes === 0 ? 0 : frame.pathBytes + 1) +
        Buffer.byteLength(name, "utf8");
      const retainedPathBytes = pathBytes + 2 * (storedPathHex?.length ?? 0);
      if (!this.#pathBytes.tryCharge(retainedPathBytes))
        this.#limit(
          SQUASHFS_PATH_BYTES_LIMIT,
          this.#pathBytes.maximum,
          this.#pathBytes.used + retainedPathBytes,
          `SquashFS entry paths exceed the ${String(this.#pathBytes.maximum)}-byte allowance`,
        );
      const path = frame.path.length === 0 ? name : `${frame.path}/${name}`;
      const identity = storedPathHex === null ? path : `/${storedPathHex}`;
      if (paths.has(identity))
        this.#malformed(`SquashFS duplicate directory entry ${path}`);
      paths.add(identity);
      if (active.has(item.inode))
        this.#malformed(`SquashFS directory cycle at ${path}`);
      // Every name is checked against the record it points at, so a second
      // name cannot borrow an inode number for another record or type.
      const location = inodeLocation(item.startBlock, item.offset);
      const bound = locations.get(item.inode);
      if (bound !== undefined && bound !== location)
        this.#malformed(
          `SquashFS directory entry ${path} points at inode ${String(item.inode)} in a different inode record than its other names`,
        );
      let parsed = cache.get(location);
      if (parsed === undefined) {
        parsed = await this.#inode(inodeTable, item.startBlock, item.offset);
        cache.set(location, parsed);
      }
      if (parsed.inode !== item.inode)
        this.#malformed(
          `SquashFS directory entry ${path} points at inode ${String(item.inode)} but the inode number is ${String(parsed.inode)}`,
        );
      // Directory entries store the basic type even for an extended inode.
      if (squashfsBasicInodeType(parsed.typeCode) !== item.typeCode)
        this.#malformed(
          `SquashFS directory entry ${path} type ${String(item.typeCode)} does not match inode type ${String(parsed.typeCode)}`,
        );
      if (bound === undefined) {
        locations.set(item.inode, location);
        if (locations.size > superblock.inodeCount)
          this.#malformed(
            `SquashFS image contains more inodes than the superblock count ${String(superblock.inodeCount)}`,
          );
      }
      if (parsed.kind === "directory") {
        if (finished.has(item.inode) || parsed.directory === null)
          this.#malformed(`SquashFS hard-linked directory at ${path}`);
        if (frame.depth + 1 > SQUASHFS_MAX_DIRECTORY_DEPTH)
          this.#limit(
            SQUASHFS_DIRECTORY_DEPTH_LIMIT,
            SQUASHFS_MAX_DIRECTORY_DEPTH,
            frame.depth + 1,
            `SquashFS directory depth ${String(frame.depth + 1)} exceeds the ${String(SQUASHFS_MAX_DIRECTORY_DEPTH)} allowance`,
          );
        active.add(item.inode);
        emitted.push(this.#entry(path, storedPathHex, parsed, 1));
        stack.push({
          path,
          pathBytes,
          storedPathHex,
          depth: frame.depth + 1,
          inode: item.inode,
          items: this.#directory(superblock, parsed.directory),
        });
      } else {
        // Each name projects its own text and hex target spellings.
        if (parsed.symlink !== null)
          this.#chargeSymlinkBytes(parsed.symlink.length * 4);
        names.set(item.inode, (names.get(item.inode) ?? 0) + 1);
        emitted.push(this.#entry(path, storedPathHex, parsed, 1));
      }
      if (emitted.length % 32 === 0) await this.#yield();
    }
    for (const entry of emitted) {
      if (entry.kind === "directory") continue;
      entry.linkCount = names.get(entry.inode) ?? 1;
    }
    return emitted;
  }

  #entry(
    path: string,
    storedPathHex: string | null,
    inode: ParsedInode,
    linkCount: number,
  ): MutableEntry {
    return {
      path,
      storedPathHex,
      inode: inode.inode,
      typeCode: inode.typeCode,
      kind: inode.kind,
      mode: inode.mode,
      uid: inode.uid,
      gid: inode.gid,
      mtime: inode.mtime,
      size: inode.size,
      linkCount,
      nlink: inode.nlink,
      symlink: inode.symlink,
      major: inode.major,
      minor: inode.minor,
      content: inode.content,
    };
  }

  async *#directory(
    superblock: SquashfsSuperblock,
    location: DirectoryLocation,
  ): AsyncGenerator<DirectoryItem> {
    if (location.listingSize === 0) return;
    const table = superblock.directoryTableStart;
    if (table === null) this.#malformed("SquashFS directory table is absent");
    // The listing's blocks are charged as they load. Blocks already loaded
    // were charged before, so refuse only when the rest cannot fit.
    const unloaded = this.#unloadedListingBytes(
      table + location.startBlock,
      location.offset,
      location.listingSize,
    );
    if (unloaded > this.#metadata.remaining)
      this.#limit(
        SQUASHFS_METADATA_BYTES_LIMIT,
        this.#metadata.maximum,
        this.#metadata.used + unloaded,
        `SquashFS directory listing of ${String(location.listingSize)} bytes exceeds the ${String(this.#metadata.maximum)} metadata-byte allowance`,
      );
    const cursor = await this.#cursor(
      table,
      location.startBlock,
      location.offset,
    );
    let consumed = 0;
    while (consumed < location.listingSize) {
      if (location.listingSize - consumed < 12)
        this.#malformed("SquashFS directory header is truncated");
      const header = await cursor.read(12);
      consumed += 12;
      const countField = le(header).u32(0);
      if (countField > 255)
        this.#malformed(
          `SquashFS directory header count ${String(countField)} exceeds 255`,
        );
      const count = countField + 1;
      const startBlock = le(header).u32(4);
      const inodeBase = le(header).u32(8);
      for (let index = 0; index < count; index += 1) {
        if (location.listingSize - consumed < 8)
          this.#malformed("SquashFS directory entry is truncated");
        const fixed = await cursor.read(8);
        consumed += 8;
        const nameSize = le(fixed).u16(6);
        if (nameSize > 255)
          this.#malformed(
            `SquashFS directory name length ${String(nameSize + 1)} exceeds 256`,
          );
        const nameLength = nameSize + 1;
        if (location.listingSize - consumed < nameLength)
          this.#malformed("SquashFS directory name is truncated");
        const name = await cursor.read(nameLength);
        consumed += nameLength;
        const inode = inodeBase + le(fixed).i16(2);
        if (inode < 1 || inode > 0xffff_ffff)
          this.#malformed("SquashFS directory inode number is outside u32");
        yield {
          name,
          typeCode: le(fixed).u16(4),
          inode,
          startBlock,
          offset: le(fixed).u16(0),
        };
      }
    }
    if (consumed !== location.listingSize)
      this.#malformed(
        "SquashFS directory listing size does not match its bytes",
      );
  }

  /**
   * Listing bytes that lie past the loaded run of metadata blocks starting at
   * `offset`. Each unloaded block is charged in full when it loads, so this
   * never exceeds what reading the listing still charges.
   */
  #unloadedListingBytes(offset: number, inner: number, size: number): number {
    let rest = size;
    let at = offset;
    let index = inner;
    for (let block = this.#blocks.get(at); block !== undefined && rest > 0;) {
      rest -= Math.min(rest, Math.max(0, block.data.length - index));
      at += 2 + block.stored;
      index = 0;
      block = this.#blocks.get(at);
    }
    return rest;
  }

  /** Display text for a stored name, and whether it is exact UTF-8. */
  #name(bytes: Buffer): { readonly text: string; readonly utf8: boolean } {
    if (bytes.includes(0) || bytes.includes(0x2f))
      this.#malformed("SquashFS directory entry name contains NUL or '/'");
    const utf8 = isStrictUtf8(bytes);
    const text = utf8 ? bytes.toString("utf8") : bytes.toString("latin1");
    if (
      text.length === 0 ||
      text === "." ||
      text === ".." ||
      text.includes("/") ||
      text.includes("\0")
    )
      this.#malformed(`SquashFS directory entry name is unsafe: ${text}`);
    return { text, utf8 };
  }

  #chargeSymlinkBytes(bytes: number): void {
    if (!this.#symlinkBytes.tryCharge(bytes))
      this.#limit(
        SQUASHFS_SYMLINK_TARGET_BYTES_LIMIT,
        this.#symlinkBytes.maximum,
        this.#symlinkBytes.used + bytes,
        `SquashFS symlink targets exceed the ${String(this.#symlinkBytes.maximum)}-byte allowance`,
      );
  }

  async #inode(
    table: number,
    block: number,
    offset: number,
  ): Promise<ParsedInode> {
    const cursor = await this.#cursor(table, block, offset);
    const base = await cursor.read(16);
    const typeCode = le(base).u16(0);
    const mode = le(base).u16(2);
    const uid = this.#id(le(base).u16(4));
    const gid = this.#id(le(base).u16(6));
    const mtime = le(base).u32(8);
    const inode = le(base).u32(12);
    const shared = { typeCode, mode, uid, gid, mtime, inode };
    switch (typeCode) {
      case 1:
      case 8:
        return { ...shared, ...(await this.#directoryInode(cursor, typeCode)) };
      case 2:
      case 9:
        return { ...shared, ...(await this.#fileInode(cursor, typeCode)) };
      case 3:
      case 10:
        return { ...shared, ...(await this.#symlinkInode(cursor, typeCode)) };
      case 4:
      case 5:
      case 11:
      case 12:
        return { ...shared, ...(await this.#deviceInode(cursor, typeCode)) };
      case 6:
      case 7:
      case 13:
      case 14:
        return { ...shared, ...(await this.#ipcInode(cursor, typeCode)) };
      default:
        this.#malformed(`SquashFS inode type ${String(typeCode)} is unknown`);
    }
  }

  async #directoryInode(
    cursor: MetaCursor,
    typeCode: number,
  ): Promise<
    Omit<ParsedInode, "typeCode" | "mode" | "uid" | "gid" | "mtime" | "inode">
  > {
    const long = typeCode === 8;
    // Short directories store start_block before nlink. Long ones reverse that
    // and append an index count, the metadata offset and an xattr reference.
    const rest = await cursor.read(long ? 24 : 16);
    const nlink = long ? le(rest).u32(0) : le(rest).u32(4);
    const fileSize = long ? le(rest).u32(4) : le(rest).u16(8);
    const startBlock = long ? le(rest).u32(8) : le(rest).u32(0);
    const offset = long ? le(rest).u16(18) : le(rest).u16(10);
    if (fileSize < 3)
      this.#malformed("SquashFS directory file_size is smaller than 3");
    return {
      kind: "directory",
      nlink,
      size: fileSize - 3,
      symlink: null,
      major: null,
      minor: null,
      content: null,
      directory: { startBlock, offset, listingSize: fileSize - 3 },
    };
  }

  async #fileInode(
    cursor: MetaCursor,
    typeCode: number,
  ): Promise<
    Omit<ParsedInode, "typeCode" | "mode" | "uid" | "gid" | "mtime" | "inode">
  > {
    const long = typeCode === 9;
    let startBlock: number;
    let fileSize: number;
    let nlink: number | null = null;
    let fragment: number;
    let fragmentOffset: number;
    if (long) {
      // start_block, file_size, sparse, nlink, fragment, offset, xattr.
      const head = await cursor.read(40);
      startBlock = this.#u64(head, 0, "start_block");
      fileSize = this.#u64(head, 8, "file_size");
      nlink = le(head).u32(24);
      fragment = le(head).u32(28);
      fragmentOffset = le(head).u32(32);
    } else {
      const head = await cursor.read(16);
      startBlock = le(head).u32(0);
      fragment = le(head).u32(4);
      fragmentOffset = le(head).u32(8);
      fileSize = le(head).u32(12);
    }
    const whole = fragment === SQUASHFS_INVALID_FRAG;
    const blockCount =
      fileSize === 0
        ? 0
        : whole
          ? Math.ceil(fileSize / this.#blockSize)
          : Math.floor(fileSize / this.#blockSize);
    const tail = whole ? 0 : fileSize % this.#blockSize;
    // Charge the list before reading it: overlapping inode records can make
    // every inode decode the same words again.
    if (!this.#dataBlocks.tryCharge(blockCount))
      this.#limit(
        SQUASHFS_DATA_BLOCK_COUNT_LIMIT,
        this.#dataBlocks.maximum,
        this.#dataBlocks.used + blockCount,
        `SquashFS data block lists exceed the ${String(this.#dataBlocks.maximum)}-block allowance`,
      );
    const list = le(await cursor.read(blockCount * 4));
    const blockWords = new Uint32Array(blockCount);
    let position = startBlock;
    let sparseBlockCount = 0;
    for (let index = 0; index < blockCount; index += 1) {
      if (index % 65536 === 65535) await this.#yield();
      const word = list.u32(index * 4);
      blockWords[index] = word;
      const storedSize = squashfsBlockStoredSize(word);
      if (storedSize === 0) {
        sparseBlockCount += 1;
        continue;
      }
      if (storedSize > this.#blockSize)
        this.#malformed(
          `SquashFS data block stored size ${String(storedSize)} exceeds the ${String(this.#blockSize)}-byte block size`,
        );
      if (position > this.#bytesUsed - storedSize)
        this.#malformed(
          `SquashFS data block at ${String(position)} does not fit the image`,
        );
      position += storedSize;
    }
    const lastBlockSize =
      whole && blockCount > 0
        ? fileSize - (blockCount - 1) * this.#blockSize
        : this.#blockSize;
    let fragmentTail: SquashfsFragmentTail | null = null;
    if (tail > 0) {
      const record = this.#fragments[fragment];
      if (record === undefined)
        this.#malformed(
          `SquashFS fragment index ${String(fragment)} is outside the fragment table`,
        );
      if (fragmentOffset > this.#blockSize - tail)
        this.#malformed("SquashFS fragment tail does not fit the block size");
      fragmentTail = {
        offset: record.offset,
        storedSize: record.storedSize,
        uncompressed: record.uncompressed,
        dataOffset: fragmentOffset,
        size: tail,
      };
    }
    return {
      kind: "file",
      nlink,
      size: fileSize,
      symlink: null,
      major: null,
      minor: null,
      content: {
        start: startBlock,
        blockWords,
        sparseBlockCount,
        lastBlockSize,
        fragment: fragmentTail,
      },
      directory: null,
    };
  }

  async #symlinkInode(
    cursor: MetaCursor,
    typeCode: number,
  ): Promise<
    Omit<ParsedInode, "typeCode" | "mode" | "uid" | "gid" | "mtime" | "inode">
  > {
    const head = await cursor.read(8);
    const nlink = le(head).u32(0);
    const size = le(head).u32(4);
    if (size > SQUASHFS_MAX_SYMLINK_TARGET_LENGTH)
      this.#malformed(
        `SquashFS symlink target length ${String(size)} exceeds ${String(SQUASHFS_MAX_SYMLINK_TARGET_LENGTH)}`,
      );
    // Charge the copy before reading it: distinct records can share the
    // metadata blocks that hold their targets.
    this.#chargeSymlinkBytes(size);
    const target = size === 0 ? Buffer.alloc(0) : await cursor.read(size);
    if (typeCode === 10) await cursor.read(4);
    return {
      kind: "symlink",
      nlink,
      size,
      symlink: target,
      major: null,
      minor: null,
      content: null,
      directory: null,
    };
  }

  async #deviceInode(
    cursor: MetaCursor,
    typeCode: number,
  ): Promise<
    Omit<ParsedInode, "typeCode" | "mode" | "uid" | "gid" | "mtime" | "inode">
  > {
    const head = await cursor.read(8);
    const nlink = le(head).u32(0);
    const rdev = le(head).u32(4);
    if (typeCode === 11 || typeCode === 12) await cursor.read(4);
    const major = (rdev & 0xfff00) >> 8;
    const minor = (rdev & 0xff) | ((rdev >> 12) & 0xfff00);
    return {
      kind: typeCode === 4 || typeCode === 11 ? "block-device" : "char-device",
      nlink,
      size: null,
      symlink: null,
      major,
      minor,
      content: null,
      directory: null,
    };
  }

  async #ipcInode(
    cursor: MetaCursor,
    typeCode: number,
  ): Promise<
    Omit<ParsedInode, "typeCode" | "mode" | "uid" | "gid" | "mtime" | "inode">
  > {
    const nlink = le(await cursor.read(4)).u32(0);
    if (typeCode === 13 || typeCode === 14) await cursor.read(4);
    return {
      kind: typeCode === 6 || typeCode === 13 ? "fifo" : "socket",
      nlink,
      size: null,
      symlink: null,
      major: null,
      minor: null,
      content: null,
      directory: null,
    };
  }

  #id(index: number): number {
    const value = this.#ids[index];
    if (value === undefined)
      this.#malformed(
        `SquashFS id index ${String(index)} is outside the id table`,
      );
    return value;
  }

  async #readFragments(
    table: number | null,
    count: number,
  ): Promise<readonly FragmentRecord[]> {
    if (table === null)
      this.#malformed("SquashFS fragment table offset is absent");
    const bytes = await this.#readIndexed(
      table,
      count,
      16,
      FRAGMENTS_PER_BLOCK,
    );
    const records: FragmentRecord[] = [];
    for (let index = 0; index < count; index += 1) {
      const at = index * 16;
      const offset = this.#u64(bytes, at, "fragment.start_block");
      const word = le(bytes).u32(at + 8);
      const storedSize = squashfsBlockStoredSize(word);
      if (storedSize === 0 || storedSize > this.#blockSize)
        this.#malformed(
          `SquashFS fragment stored size ${String(storedSize)} exceeds the ${String(this.#blockSize)}-byte block size`,
        );
      if (offset > this.#bytesUsed - storedSize)
        this.#malformed("SquashFS fragment block does not fit the image");
      records.push({
        offset,
        storedSize,
        uncompressed: squashfsBlockIsUncompressed(word),
      });
    }
    return records;
  }

  async #readIndexedU32(
    table: number,
    count: number,
    perBlock: number,
  ): Promise<readonly number[]> {
    const bytes = await this.#readIndexed(table, count, 4, perBlock);
    const values: number[] = [];
    for (let index = 0; index < count; index += 1)
      values.push(le(bytes).u32(index * 4));
    return values;
  }

  async #readIndexed(
    table: number,
    count: number,
    entryBytes: number,
    perBlock: number,
  ): Promise<Buffer> {
    const blocks = Math.ceil(count / perBlock);
    const indexBytes = blocks * 8;
    if (table > this.#bytesUsed - indexBytes)
      this.#malformed("SquashFS table index does not fit the image", table);
    const index = await this.#exact(table, indexBytes);
    const out = Buffer.alloc(count * entryBytes);
    for (let block = 0; block < blocks; block += 1) {
      const pointer = this.#u64(index, block * 8, "table_index");
      const loaded = await this.#load(pointer);
      const start = block * perBlock * entryBytes;
      const need = Math.min(entryBytes * perBlock, out.length - start);
      if (loaded.data.length < need)
        this.#malformed("SquashFS table metadata block is short", pointer);
      loaded.data.copy(out, start, 0, need);
    }
    return out;
  }

  async #cursor(
    table: number,
    blockOffset: number,
    inner: number,
  ): Promise<MetaCursor> {
    const cursor = new MetaCursor((offset) => this.#load(offset));
    await cursor.seek(table + blockOffset, inner);
    return cursor;
  }

  async #load(offset: number): Promise<MetaBlock> {
    const cached = this.#blocks.get(offset);
    if (cached !== undefined) return cached;
    await this.#yield();
    if (offset < SQUASHFS_SUPERBLOCK_BYTES || offset > this.#bytesUsed - 2)
      this.#malformed(
        `SquashFS metadata block at ${String(offset)} is outside the image`,
        offset,
      );
    const header = le(await this.#exact(offset, 2)).u16(0);
    const uncompressed = (header & 0x8000) !== 0;
    const stored = header & 0x7fff;
    if (stored === 0 || stored > SQUASHFS_METADATA_SIZE)
      this.#malformed(
        `SquashFS metadata block at ${String(offset)} declares ${String(stored)} stored bytes`,
        offset,
      );
    if (offset + 2 > this.#bytesUsed - stored)
      this.#malformed(
        `SquashFS metadata block at ${String(offset)} does not fit the image`,
        offset,
      );
    const payload = await this.#exact(offset + 2, stored);
    const data = uncompressed
      ? payload
      : await decodeSquashfsBlock(
          this.#compressor,
          payload,
          SQUASHFS_METADATA_SIZE,
          offset,
        );
    if (data.length > SQUASHFS_METADATA_SIZE)
      this.#malformed(
        "SquashFS metadata block decompresses above 8192 bytes",
        offset,
      );
    if (data.length === 0)
      this.#malformed(
        `SquashFS metadata block at ${String(offset)} decompresses to no bytes`,
        offset,
      );
    const charge = data.length + METADATA_BLOCK_RECORD_BYTES;
    if (!this.#metadata.tryCharge(charge))
      this.#limit(
        SQUASHFS_METADATA_BYTES_LIMIT,
        this.#metadata.maximum,
        this.#metadata.used + charge,
        `SquashFS metadata bytes exceed the ${String(this.#metadata.maximum)} allowance`,
      );
    // zlib, Zstandard and image reads can return views into larger buffers.
    // Cache a tightly sized copy so the charge covers what the cache keeps alive.
    const retained =
      data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
        ? data
        : Buffer.alloc(data.length);
    if (retained !== data) data.copy(retained);
    const block = { data: retained, stored };
    this.#blocks.set(offset, block);
    return block;
  }

  async #exact(offset: number, length: number): Promise<Buffer> {
    if (
      length < 0 ||
      offset < 0 ||
      offset > this.#fileSize - length ||
      !Number.isSafeInteger(offset + length)
    )
      this.#truncated(
        `SquashFS read at ${String(offset)} length ${String(length)} does not fit the image`,
        offset,
      );
    const bytes = asBuffer(await this.#read(offset, length));
    if (bytes.length !== length)
      this.#truncated(
        `SquashFS read at ${String(offset)} returned ${String(bytes.length)} of ${String(length)} bytes`,
        offset,
      );
    return bytes;
  }

  #table(bytes: Buffer, offset: number, field: string): number | null {
    const value = le(bytes).word(offset, 64);
    if (value === SQUASHFS_INVALID_BLOCK) return null;
    return this.#finite(value, field, offset);
  }

  #u64(bytes: Buffer, offset: number, field: string): number {
    return this.#finite(le(bytes).word(offset, 64), field, offset);
  }

  #finite(value: bigint, field: string, offset: number): number {
    if (value > BigInt(Number.MAX_SAFE_INTEGER))
      this.#malformed(
        `SquashFS ${field} exceeds the exact integer range`,
        offset,
      );
    return Number(value);
  }

  async #yield(): Promise<void> {
    await this.#checkpoint?.(true);
  }

  #malformed(detail: string, offset?: number): never {
    throw malformedInput(
      FORMAT,
      detail,
      offset === undefined ? {} : { offset },
    );
  }

  #truncated(detail: string, offset: number): never {
    throw truncatedInput(FORMAT, detail, { offset });
  }

  #unsupported(detail: string, offset: number): never {
    throw unsupportedInput(FORMAT, detail, { offset });
  }

  #limit(
    name: string,
    maximum: number,
    required: number | undefined,
    detail: string,
  ): never {
    throw decodeLimit(FORMAT, detail, {
      name,
      maximum,
      ...(required === undefined ? {} : { required }),
    });
  }
}

/** Decompress one stored block, as a typed parse failure when it is unreadable. */
const decodeSquashfsBlock = async (
  compressor: SquashfsStoredCompressor,
  stored: Buffer,
  maxOutputLength: number,
  offset: number,
  assertActive?: () => void,
): Promise<Buffer> => {
  try {
    return await decompressSquashfsBlock(
      compressor,
      stored,
      maxOutputLength,
      assertActive,
    );
  } catch (cause) {
    if (!(cause instanceof SquashfsCompressionError)) throw cause;
    if (cause.reason === "window")
      throw decodeLimit(FORMAT, cause.message, {
        name: SQUASHFS_ZSTD_WINDOW_LIMIT,
        maximum: SQUASHFS_ZSTD_WINDOW_MAX_BYTES,
      });
    throw malformedInput(FORMAT, cause.message, { offset });
  }
};

/** Expand a file's compact block list into its data blocks, in file order. */
export function* squashfsDataBlocks(
  content: SquashfsFileContent,
  blockSize: number,
): Generator<SquashfsDataBlock> {
  const last = content.blockWords.length - 1;
  let position = content.start;
  for (let index = 0; index <= last; index += 1) {
    const word = content.blockWords[index]!;
    const storedSize = squashfsBlockStoredSize(word);
    const expectedSize = index === last ? content.lastBlockSize : blockSize;
    if (storedSize === 0) {
      yield {
        offset: 0,
        storedSize: 0,
        uncompressed: true,
        expectedSize,
        sparse: true,
      };
      continue;
    }
    yield {
      offset: position,
      storedSize,
      uncompressed: squashfsBlockIsUncompressed(word),
      expectedSize,
      sparse: false,
    };
    position += storedSize;
  }
}

/**
 * Stream one regular file: its data blocks in order, a zero run for each
 * sparse block, then its fragment tail. Each block decodes within the image
 * block size; a block whose decoded length differs from its share of the
 * file is malformed. `fragmentBlocks` may reuse a fragment block decoded for
 * another file. Throws `ParseFailureError`, or whatever `assertActive` or
 * `fragmentBlocks` throws.
 */
export async function* squashfsFileChunks(
  superblock: SquashfsSuperblock,
  content: SquashfsFileContent,
  read: SquashfsRead,
  assertActive?: () => void,
  fragmentBlocks?: SquashfsFragmentBlocks,
): AsyncGenerator<Buffer> {
  if (!DECODED_COMPRESSORS.has(superblock.compressor))
    throw unsupportedInput(
      FORMAT,
      squashfsCompressorLimitation(superblock.compressor),
      {},
    );
  const compressor = superblock.compressor as SquashfsStoredCompressor;
  let sparseBytesSinceYield = 0;
  for (const block of squashfsDataBlocks(content, superblock.blockSize)) {
    if (block.sparse) {
      if (sparseBytesSinceYield >= SQUASHFS_SPARSE_YIELD_BYTES) {
        // A run of holes does no I/O, so let timers and cancellation run.
        sparseBytesSinceYield = 0;
        await setImmediate();
        assertActive?.();
      }
      sparseBytesSinceYield += block.expectedSize;
      yield Buffer.alloc(block.expectedSize);
      continue;
    }
    const stored = asBuffer(await read(block.offset, block.storedSize));
    const data = block.uncompressed
      ? stored
      : await decodeSquashfsBlock(
          compressor,
          stored,
          superblock.blockSize,
          block.offset,
          assertActive,
        );
    if (data.length !== block.expectedSize)
      throw malformedInput(
        FORMAT,
        `SquashFS data block at ${String(block.offset)} decodes to ${String(data.length)} bytes, not ${String(block.expectedSize)}`,
        { offset: block.offset },
      );
    yield data;
  }
  const tail = content.fragment;
  if (tail === null) return;
  const decode = async (): Promise<Buffer> => {
    const stored = asBuffer(await read(tail.offset, tail.storedSize));
    return tail.uncompressed
      ? stored
      : decodeSquashfsBlock(
          compressor,
          stored,
          superblock.blockSize,
          tail.offset,
          assertActive,
        );
  };
  const data =
    fragmentBlocks === undefined
      ? await decode()
      : await fragmentBlocks(tail, decode);
  if (tail.dataOffset > data.length - tail.size)
    throw malformedInput(
      FORMAT,
      `SquashFS fragment block at ${String(tail.offset)} holds ${String(data.length)} bytes, too few for a ${String(tail.size)}-byte tail at ${String(tail.dataOffset)}`,
      { offset: tail.offset },
    );
  yield data.subarray(tail.dataOffset, tail.dataOffset + tail.size);
}

class MetaCursor {
  #offset = 0;
  #index = 0;
  #block: MetaBlock | undefined;

  constructor(private readonly load: (offset: number) => Promise<MetaBlock>) {}

  async seek(offset: number, inner: number): Promise<void> {
    this.#offset = offset;
    this.#block = await this.load(offset);
    if (inner > this.#block.data.length)
      throw malformedInput(
        FORMAT,
        `SquashFS metadata offset ${String(inner)} is past its block`,
        { offset },
      );
    this.#index = inner;
  }

  async read(length: number): Promise<Buffer> {
    if (length === 0) return Buffer.alloc(0);
    const out = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const block = this.#block;
      if (block === undefined)
        throw malformedInput(FORMAT, "SquashFS metadata cursor is unset");
      const available = block.data.length - this.#index;
      if (available <= 0) {
        this.#offset += 2 + block.stored;
        this.#index = 0;
        this.#block = await this.load(this.#offset);
        continue;
      }
      const take = Math.min(available, length - filled);
      block.data.copy(out, filled, this.#index, this.#index + take);
      this.#index += take;
      filled += take;
    }
    return out;
  }
}
