import { constants, deflateSync, zstdCompressSync } from "node:zlib";

import type { SquashfsStoredCompressor } from "./squashfsCompression.js";

/**
 * Builds SquashFS 4.0 little-endian images in the layout `mksquashfs` writes:
 * superblock, data and fragment blocks, inode table, directory table,
 * fragment table and id table. Directories are written children first, so
 * the root inode comes last.
 */

const METADATA_SIZE = 8192;
const INVALID = 0xffff_ffff_ffff_ffffn;
const NO_FRAGMENT = 0xffff_ffff;
const UNCOMPRESSED_DATA = 0x0100_0000;
const UNCOMPRESSED_METADATA = 0x8000;
const COMPRESSOR_IDS = { gzip: 1, xz: 4, lz4: 5, zstd: 6 } as const;

export type SquashfsFixtureNode =
  | SquashfsFixtureDirectory
  | SquashfsFixtureFile
  | {
      readonly kind: "symlink";
      readonly name: string;
      readonly target: string | Buffer;
    }
  | {
      readonly kind: "block-device" | "char-device";
      readonly name: string;
      readonly major: number;
      readonly minor: number;
    }
  | { readonly kind: "fifo" | "socket"; readonly name: string }
  /** A second name for a file node that appears elsewhere in the tree. */
  | {
      readonly kind: "hardlink";
      readonly name: string;
      readonly file: SquashfsFixtureFile;
    };

export interface SquashfsFixtureDirectory {
  readonly kind: "directory";
  readonly name: string;
  readonly mode?: number;
  readonly children: readonly SquashfsFixtureNode[];
}

export interface SquashfsFixtureFile {
  readonly kind: "file";
  /** Stored name bytes; a string is written as UTF-8. */
  readonly name: string | Buffer;
  readonly data: Buffer;
  readonly mode?: number;
  /** Store the tail in a fragment block. Defaults to true. */
  readonly fragment?: boolean;
  /** Write the extended inode layout. Hard-linked files always use it. */
  readonly extended?: boolean;
}

export interface SquashfsFixtureOptions {
  readonly compressor?: SquashfsStoredCompressor;
  readonly blockSize?: number;
  /** Store all-zero data blocks as sparse holes. Defaults to true. */
  readonly sparse?: boolean;
  readonly mkfsTime?: number;
  readonly mtime?: number;
  readonly uid?: number;
  readonly gid?: number;
  /** Store metadata blocks uncompressed so tests can patch them in place. */
  readonly uncompressedMetadata?: boolean;
}

const compress = (
  compressor: SquashfsStoredCompressor,
  raw: Buffer,
): Buffer => {
  switch (compressor) {
    case "gzip":
      return deflateSync(raw);
    case "zstd":
      return zstdCompressSync(raw, {
        params: { [constants.ZSTD_c_windowLog]: 20 },
      });
    case "lz4":
      return encodeLz4Block(raw);
  }
};

/** A greedy LZ4 block encoder whose last sequence is literals only. */
export const encodeLz4Block = (src: Buffer): Buffer => {
  if (src.length === 0) return Buffer.alloc(0);
  const out: number[] = [];
  const pushLength = (length: number): number => {
    if (length < 15) return length;
    let rest = length - 15;
    while (rest >= 255) {
      out.push(255);
      rest -= 255;
    }
    out.push(rest);
    return 15;
  };
  const matchLimit = src.length - Math.min(5, src.length);
  const recent = new Map<number, number>();
  let anchor = 0;
  let cursor = 0;
  while (cursor < matchLimit) {
    const key = src.readUInt32LE(Math.min(cursor, src.length - 4));
    const origin = cursor + 4 <= src.length ? recent.get(key) : undefined;
    if (cursor + 4 <= src.length) recent.set(key, cursor);
    let length = 0;
    if (origin !== undefined && cursor - origin <= 65535)
      while (
        cursor + length < matchLimit &&
        src[origin + length] === src[cursor + length]
      )
        length += 1;
    if (origin === undefined || length < 4) {
      cursor += 1;
      continue;
    }
    const tokenAt = out.length;
    out.push(0);
    const literalNibble = pushLength(cursor - anchor);
    for (let index = anchor; index < cursor; index += 1) out.push(src[index]!);
    const distance = cursor - origin;
    out.push(distance & 0xff, distance >> 8);
    const matchNibble = pushLength(length - 4);
    out[tokenAt] = (literalNibble << 4) | matchNibble;
    cursor += length;
    anchor = cursor;
  }
  const tokenAt = out.length;
  out.push(0);
  out[tokenAt] = pushLength(src.length - anchor) << 4;
  for (let index = anchor; index < src.length; index += 1)
    out.push(src[index]!);
  return Buffer.from(out);
};

const nameBytes = (name: string | Buffer): Buffer =>
  typeof name === "string" ? Buffer.from(name, "utf8") : name;

/** Metadata stream: 8 KiB blocks, each behind a 16-bit size header. */
class MetadataWriter {
  readonly #blocks: Buffer[] = [];
  /** Stream offset of each block's size header. */
  readonly #starts: number[] = [];
  #written = 0;
  #pending: Buffer[] = [];
  #pendingBytes = 0;

  constructor(
    readonly compressor: SquashfsStoredCompressor,
    readonly uncompressed = false,
  ) {}

  /** (stored offset of the current block) << 16 | offset inside it. */
  get reference(): { readonly block: number; readonly offset: number } {
    return { block: this.#written, offset: this.#pendingBytes };
  }

  write(bytes: Buffer): void {
    let rest = bytes;
    while (rest.length > 0) {
      const take = Math.min(METADATA_SIZE - this.#pendingBytes, rest.length);
      this.#pending.push(rest.subarray(0, take));
      this.#pendingBytes += take;
      rest = rest.subarray(take);
      if (this.#pendingBytes === METADATA_SIZE) this.#flush();
    }
  }

  /** Block start offsets relative to the stream, after the final flush. */
  finish(): { readonly bytes: Buffer; readonly starts: readonly number[] } {
    if (this.#pendingBytes > 0) this.#flush();
    return { bytes: Buffer.concat(this.#blocks), starts: [...this.#starts] };
  }

  #flush(): void {
    const raw = Buffer.concat(this.#pending);
    const packed = this.uncompressed ? raw : compress(this.compressor, raw);
    const header = Buffer.alloc(2);
    const stored = packed.length < raw.length ? packed : raw;
    header.writeUInt16LE(
      packed.length < raw.length
        ? packed.length
        : raw.length | UNCOMPRESSED_METADATA,
    );
    this.#starts.push(this.#written);
    this.#blocks.push(header, stored);
    this.#written += 2 + stored.length;
    this.#pending = [];
    this.#pendingBytes = 0;
  }
}

interface Written {
  readonly number: number;
  readonly block: number;
  readonly offset: number;
  readonly basicType: number;
}

interface FileData {
  readonly start: number;
  readonly words: readonly number[];
  readonly fragment: number;
  readonly fragmentOffset: number;
  readonly sparseBytes: number;
}

/** Build one image whose root directory holds `children`. */
export const buildSquashfsImage = (
  children: readonly SquashfsFixtureNode[],
  options: SquashfsFixtureOptions = {},
): Buffer => {
  const compressor = options.compressor ?? "gzip";
  const blockSize = options.blockSize ?? 4096;
  const sparse = options.sparse ?? true;
  const mtime = options.mtime ?? 1_700_000_000;
  const ids = [options.uid ?? 0];
  if ((options.gid ?? 0) !== ids[0]) ids.push(options.gid ?? 0);
  const uidIndex = 0;
  const gidIndex = ids.indexOf(options.gid ?? 0);

  // Data area: every file's blocks, then fragment blocks as they fill.
  const data: Buffer[] = [Buffer.alloc(96)];
  let position = 96;
  const fragments: { start: number; word: number }[] = [];
  let fragmentParts: Buffer[] = [];
  let fragmentBytes = 0;
  const flushFragment = (): void => {
    if (fragmentBytes === 0) return;
    const raw = Buffer.concat(fragmentParts);
    const packed = compress(compressor, raw);
    const stored = packed.length < raw.length ? packed : raw;
    fragments.push({
      start: position,
      word:
        packed.length < raw.length
          ? packed.length
          : raw.length | UNCOMPRESSED_DATA,
    });
    data.push(stored);
    position += stored.length;
    fragmentParts = [];
    fragmentBytes = 0;
  };
  const fileData = new Map<SquashfsFixtureFile, FileData>();
  const storeFile = (file: SquashfsFixtureFile): void => {
    if (fileData.has(file)) return;
    const useFragment = file.fragment ?? true;
    const tail = useFragment ? file.data.length % blockSize : 0;
    const whole = file.data.length - tail;
    const start = position;
    const words: number[] = [];
    let sparseBytes = 0;
    for (let at = 0; at < whole;) {
      const raw = file.data.subarray(at, Math.min(at + blockSize, whole));
      at += raw.length;
      if (sparse && raw.every((byte) => byte === 0)) {
        words.push(0);
        sparseBytes += raw.length;
        continue;
      }
      const packed = compress(compressor, raw);
      const stored = packed.length < raw.length ? packed : raw;
      words.push(
        packed.length < raw.length
          ? packed.length
          : raw.length | UNCOMPRESSED_DATA,
      );
      data.push(stored);
      position += stored.length;
    }
    let fragment = NO_FRAGMENT;
    let fragmentOffset = 0;
    if (tail > 0) {
      if (fragmentBytes + tail > blockSize) flushFragment();
      fragment = fragments.length;
      fragmentOffset = fragmentBytes;
      fragmentParts.push(file.data.subarray(whole));
      fragmentBytes += tail;
    }
    fileData.set(file, { start, words, fragment, fragmentOffset, sparseBytes });
  };
  const visitData = (nodes: readonly SquashfsFixtureNode[]): void => {
    for (const node of nodes) {
      if (node.kind === "file") storeFile(node);
      if (node.kind === "hardlink") storeFile(node.file);
      if (node.kind === "directory") visitData(node.children);
    }
  };
  visitData(children);
  flushFragment();

  const linkCounts = new Map<SquashfsFixtureFile, number>();
  const countLinks = (nodes: readonly SquashfsFixtureNode[]): void => {
    for (const node of nodes) {
      const file =
        node.kind === "file"
          ? node
          : node.kind === "hardlink"
            ? node.file
            : undefined;
      if (file !== undefined)
        linkCounts.set(file, (linkCounts.get(file) ?? 0) + 1);
      if (node.kind === "directory") countLinks(node.children);
    }
  };
  countLinks(children);

  const plainMetadata = options.uncompressedMetadata ?? false;
  const inodes = new MetadataWriter(compressor, plainMetadata);
  const directories = new MetadataWriter(compressor, plainMetadata);
  let inodeCount = 0;
  const written = new Map<object, Written>();
  const base = (type: number, mode: number, number: number): Buffer => {
    const bytes = Buffer.alloc(16);
    bytes.writeUInt16LE(type, 0);
    bytes.writeUInt16LE(mode, 2);
    bytes.writeUInt16LE(uidIndex, 4);
    bytes.writeUInt16LE(gidIndex, 6);
    bytes.writeUInt32LE(mtime, 8);
    bytes.writeUInt32LE(number, 12);
    return bytes;
  };
  const emit = (key: object, basicType: number, bytes: Buffer): Written => {
    const at = inodes.reference;
    inodes.write(bytes);
    const record = { number: bytes.readUInt32LE(12), ...at, basicType };
    written.set(key, record);
    return record;
  };

  const writeLeaf = (
    node: Exclude<SquashfsFixtureNode, SquashfsFixtureDirectory>,
  ): Written => {
    if (node.kind === "hardlink") return writeLeaf(node.file);
    const done = written.get(node);
    if (done !== undefined) return done;
    inodeCount += 1;
    const number = inodeCount;
    switch (node.kind) {
      case "file": {
        const facts = fileData.get(node)!;
        const links = linkCounts.get(node) ?? 1;
        const extended = node.extended === true || links > 1;
        const list = Buffer.alloc(facts.words.length * 4);
        facts.words.forEach((word, index) =>
          list.writeUInt32LE(word, index * 4),
        );
        if (extended) {
          const head = Buffer.alloc(40);
          head.writeBigUInt64LE(BigInt(facts.start), 0);
          head.writeBigUInt64LE(BigInt(node.data.length), 8);
          head.writeBigUInt64LE(BigInt(facts.sparseBytes), 16);
          head.writeUInt32LE(links, 24);
          head.writeUInt32LE(facts.fragment, 28);
          head.writeUInt32LE(facts.fragmentOffset, 32);
          head.writeUInt32LE(0xffff_ffff, 36);
          return emit(
            node,
            2,
            Buffer.concat([base(9, node.mode ?? 0o644, number), head, list]),
          );
        }
        const head = Buffer.alloc(16);
        head.writeUInt32LE(facts.start, 0);
        head.writeUInt32LE(facts.fragment, 4);
        head.writeUInt32LE(facts.fragmentOffset, 8);
        head.writeUInt32LE(node.data.length, 12);
        return emit(
          node,
          2,
          Buffer.concat([base(2, node.mode ?? 0o644, number), head, list]),
        );
      }
      case "symlink": {
        const target =
          typeof node.target === "string"
            ? Buffer.from(node.target, "utf8")
            : node.target;
        const head = Buffer.alloc(8);
        head.writeUInt32LE(1, 0);
        head.writeUInt32LE(target.length, 4);
        return emit(
          node,
          3,
          Buffer.concat([base(3, 0o777, number), head, target]),
        );
      }
      case "block-device":
      case "char-device": {
        const type = node.kind === "block-device" ? 4 : 5;
        const head = Buffer.alloc(8);
        head.writeUInt32LE(1, 0);
        head.writeUInt32LE(
          (node.minor & 0xff) |
            (node.major << 8) |
            ((node.minor & ~0xff) << 12),
          4,
        );
        return emit(
          node,
          type,
          Buffer.concat([base(type, 0o600, number), head]),
        );
      }
      case "fifo":
      case "socket": {
        const type = node.kind === "fifo" ? 6 : 7;
        const head = Buffer.alloc(4);
        head.writeUInt32LE(1, 0);
        return emit(
          node,
          type,
          Buffer.concat([base(type, 0o644, number), head]),
        );
      }
    }
  };

  const writeDirectory = (
    node: {
      readonly children: readonly SquashfsFixtureNode[];
      readonly mode?: number;
    },
    parent: number,
  ): Written => {
    const sorted = [...node.children].sort((left, right) =>
      Buffer.compare(nameBytes(left.name), nameBytes(right.name)),
    );
    // Subdirectories need this directory's number as their parent, so it is
    // reserved before them; mksquashfs numbers the same way.
    inodeCount += 1;
    const self = inodeCount;
    const rows = sorted.map((child) => ({
      name: nameBytes(child.name),
      written:
        child.kind === "directory"
          ? writeDirectory(child, self)
          : writeLeaf(child),
    }));
    const listing = directories.reference;
    let listingBytes = 0;
    for (let index = 0; index < rows.length;) {
      const first = rows[index]!;
      let count = 1;
      while (count < 256 && index + count < rows.length) {
        const row = rows[index + count]!;
        if (
          row.written.block !== first.written.block ||
          Math.abs(row.written.number - first.written.number) > 32767
        )
          break;
        count += 1;
      }
      const header = Buffer.alloc(12);
      header.writeUInt32LE(count - 1, 0);
      header.writeUInt32LE(first.written.block, 4);
      header.writeUInt32LE(first.written.number, 8);
      directories.write(header);
      listingBytes += 12;
      for (const row of rows.slice(index, index + count)) {
        const entry = Buffer.alloc(8);
        entry.writeUInt16LE(row.written.offset, 0);
        entry.writeInt16LE(row.written.number - first.written.number, 2);
        entry.writeUInt16LE(row.written.basicType, 4);
        entry.writeUInt16LE(row.name.length - 1, 6);
        directories.write(Buffer.concat([entry, row.name]));
        listingBytes += 8 + row.name.length;
      }
      index += count;
    }
    const subdirectories = node.children.filter(
      (child) => child.kind === "directory",
    ).length;
    const head = Buffer.alloc(16);
    head.writeUInt32LE(listing.block, 0);
    head.writeUInt32LE(2 + subdirectories, 4);
    head.writeUInt16LE(listingBytes + 3, 8);
    head.writeUInt16LE(listing.offset, 10);
    head.writeUInt32LE(parent, 12);
    return emit(
      node,
      1,
      Buffer.concat([base(1, node.mode ?? 0o755, self), head]),
    );
  };

  const rootNode = { children };
  const root = writeDirectory(rootNode, 0);
  const inodeTable = inodes.finish();
  const directoryTable = directories.finish();

  const indexed = (
    entries: readonly Buffer[],
  ): { readonly blocks: Buffer; readonly starts: readonly number[] } => {
    const writer = new MetadataWriter(compressor, plainMetadata);
    for (const entry of entries) writer.write(entry);
    const finished = writer.finish();
    return { blocks: finished.bytes, starts: finished.starts };
  };

  const inodeTableStart = position;
  const directoryTableStart = inodeTableStart + inodeTable.bytes.length;
  let cursor = directoryTableStart + directoryTable.bytes.length;
  const tail: Buffer[] = [inodeTable.bytes, directoryTable.bytes];

  let fragmentTableStart: bigint = INVALID;
  if (fragments.length > 0) {
    const table = indexed(
      fragments.map(({ start, word }) => {
        const record = Buffer.alloc(16);
        record.writeBigUInt64LE(BigInt(start), 0);
        record.writeUInt32LE(word, 8);
        return record;
      }),
    );
    const blocksAt = cursor;
    tail.push(table.blocks);
    cursor += table.blocks.length;
    const index = Buffer.alloc(table.starts.length * 8);
    table.starts.forEach((start, at) =>
      index.writeBigUInt64LE(BigInt(blocksAt + start), at * 8),
    );
    fragmentTableStart = BigInt(cursor);
    tail.push(index);
    cursor += index.length;
  }

  const idTable = indexed(
    ids.map((id) => {
      const record = Buffer.alloc(4);
      record.writeUInt32LE(id, 0);
      return record;
    }),
  );
  const idBlocksAt = cursor;
  tail.push(idTable.blocks);
  cursor += idTable.blocks.length;
  const idIndex = Buffer.alloc(idTable.starts.length * 8);
  idTable.starts.forEach((start, at) =>
    idIndex.writeBigUInt64LE(BigInt(idBlocksAt + start), at * 8),
  );
  const idTableStart = cursor;
  tail.push(idIndex);
  cursor += idIndex.length;

  const bytesUsed = cursor;
  const padding = (4096 - (bytesUsed % 4096)) % 4096;
  const image = Buffer.concat([...data, ...tail, Buffer.alloc(padding)]);

  image.write("hsqs", 0, "latin1");
  image.writeUInt32LE(inodeCount, 4);
  image.writeUInt32LE(options.mkfsTime ?? mtime, 8);
  image.writeUInt32LE(blockSize, 12);
  image.writeUInt32LE(fragments.length, 16);
  image.writeUInt16LE(COMPRESSOR_IDS[compressor], 20);
  image.writeUInt16LE(Math.log2(blockSize), 22);
  // no-xattrs
  image.writeUInt16LE(1 << 9, 24);
  image.writeUInt16LE(ids.length, 26);
  image.writeUInt16LE(4, 28);
  image.writeUInt16LE(0, 30);
  image.writeBigUInt64LE(
    BigInt(root.block) * 0x1_0000n + BigInt(root.offset),
    32,
  );
  image.writeBigUInt64LE(BigInt(bytesUsed), 40);
  image.writeBigUInt64LE(BigInt(idTableStart), 48);
  image.writeBigUInt64LE(INVALID, 56);
  image.writeBigUInt64LE(BigInt(inodeTableStart), 64);
  image.writeBigUInt64LE(BigInt(directoryTableStart), 72);
  image.writeBigUInt64LE(fragmentTableStart, 80);
  image.writeBigUInt64LE(INVALID, 88);
  return image;
};

/**
 * Where an image built with `uncompressedMetadata` keeps its records, for
 * patching. Small images hold each table in one block behind a 2-byte header.
 */
export const squashfsPlainLayout = (
  image: Buffer,
): {
  readonly inodeData: number;
  readonly directoryData: number;
  readonly rootOffset: number;
} => ({
  inodeData: Number(image.readBigUInt64LE(64)) + 2,
  directoryData: Number(image.readBigUInt64LE(72)) + 2,
  rootOffset: Number(image.readBigUInt64LE(32) & 0xffffn),
});

/** Directory entry fields, after a listing's 12-byte header. */
export const SQUASHFS_ENTRY_FIELDS = {
  offset: 0,
  inodeDelta: 2,
  type: 4,
} as const;

/** Patch the superblock compressor id, as an image made by another compressor would declare. */
export const withSquashfsCompressorId = (image: Buffer, id: number): Buffer => {
  const copy = Buffer.from(image);
  copy.writeUInt16LE(id, 20);
  return copy;
};

/** File bytes with a sparse middle block, a compressible block and a tail. */
export const squashfsSampleBinary = (blockSize = 4096): Buffer =>
  Buffer.concat([
    Buffer.from("ELF-like header ".repeat(blockSize / 16), "latin1"),
    Buffer.alloc(blockSize),
    Buffer.from(
      Array.from({ length: blockSize }, (_, index) => (index * 31) & 0xff),
    ),
    Buffer.from("tail bytes in a fragment"),
  ]);

/**
 * A small router root filesystem: nested directories, a file with data
 * blocks, a sparse block and a fragment tail, a hard link, a symlink, a
 * device node and a fifo.
 */
export const sampleSquashfsTree = (): readonly SquashfsFixtureNode[] => {
  const busybox: SquashfsFixtureFile = {
    kind: "file",
    name: "busybox",
    data: squashfsSampleBinary(),
    mode: 0o755,
  };
  return [
    {
      kind: "directory",
      name: "bin",
      children: [busybox, { kind: "symlink", name: "sh", target: "busybox" }],
    },
    {
      kind: "directory",
      name: "etc",
      children: [
        {
          kind: "file",
          name: "banner",
          data: Buffer.from("OpenWrt-like banner\n"),
        },
        {
          kind: "directory",
          name: "config",
          children: [
            {
              kind: "file",
              name: "network",
              data: Buffer.from("config interface 'lan'\n"),
            },
            { kind: "file", name: "empty", data: Buffer.alloc(0) },
          ],
        },
      ],
    },
    {
      kind: "directory",
      name: "dev",
      children: [
        { kind: "char-device", name: "console", major: 5, minor: 1 },
        { kind: "fifo", name: "initctl" },
      ],
    },
    {
      kind: "directory",
      name: "sbin",
      children: [{ kind: "hardlink", name: "init", file: busybox }],
    },
  ];
};
