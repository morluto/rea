const SUPERBLOCK = 1024;
const METADATA_BLOCKS = 8;
const SLOT = 32;
const NO_ADDRESS = 0xffff_ffff;
const MODES = {
  fifo: 0x1000,
  directory: 0x4000,
  file: 0x8000,
  symlink: 0xa000,
};

export type ErofsAlgorithmBits = 0 | 1 | 2 | 3;

export type ErofsPiece = { readonly length: number } & (
  | { readonly plain: Buffer }
  | { readonly encoded: Buffer; readonly blocks?: number }
  | { readonly hole: true }
  | { readonly partial: Buffer }
  | { readonly packedAt: number }
);

export type ErofsStorage =
  | { readonly kind: "flat"; readonly inline?: boolean }
  | {
      readonly kind: "chunks";
      readonly indexed?: boolean;
      readonly bits?: number;
      readonly device?: number;
    }
  | { readonly kind: "packed"; readonly offset: number }
  | {
      readonly kind: "compressed";
      readonly index: "full" | "compact";
      readonly pieces: readonly ErofsPiece[];
      readonly narrow?: boolean;
      readonly large?: boolean;
      readonly inlineTail?: boolean;
      readonly interlaced?: boolean;
      readonly algorithm?: ErofsAlgorithmBits;
    };

export interface ErofsFixtureNode {
  readonly path: string;
  readonly data?: Buffer;
  readonly size?: number;
  readonly storage?: ErofsStorage;
  readonly target?: string;
  readonly directory?: true;
  readonly fifo?: true;
  readonly hardLinkTo?: string;
  readonly name?: Buffer;
  readonly mode?: number;
  readonly extended?: boolean;
}

export interface ErofsFixtureOptions {
  readonly blockSize?: number;
  readonly incompatible?: number;
  readonly algorithms?: number;
  readonly extraDevices?: number;
  readonly packed?: Omit<ErofsFixtureNode, "path">;
}

export interface ErofsFixture {
  readonly bytes: Buffer;
  readonly inodeOffset: ReadonlyMap<string, number>;
  readonly inodes: ReadonlyMap<string, number>;
}

export const EROFS_FEATURE = {
  zeroPadding: 0x01,
  compressionConfigs: 0x02,
  chunks: 0x04,
  devices: 0x08,
  inlineTail: 0x10,
  fragments: 0x20,
  wideAddresses: 0x80,
};

const lengthBytes = (value: number): Buffer => {
  const rest = value - 15;
  return rest < 0
    ? Buffer.alloc(0)
    : Buffer.concat([
        Buffer.alloc(Math.floor(rest / 255), 255),
        Buffer.of(rest % 255),
      ]);
};

export const lz4Repeat = (unit: Buffer, length: number): Buffer => {
  const match = length - unit.length - 4;
  return Buffer.concat([
    Buffer.of((Math.min(unit.length, 15) << 4) | Math.min(match, 15)),
    lengthBytes(unit.length),
    unit,
    Buffer.of(unit.length & 0xff, unit.length >>> 8),
    lengthBytes(match),
    Buffer.of(0),
  ]);
};

const alignUp = (value: number, unit: number): number =>
  Math.ceil(value / unit) * unit;

interface Head {
  readonly start: number;
  readonly within: number;
  readonly block: number;
  readonly blocks: number;
  readonly type: 0 | 1;
  readonly flags: number;
}

export const buildErofsImage = (
  nodes: readonly ErofsFixtureNode[],
  {
    blockSize = 4096,
    incompatible = EROFS_FEATURE.zeroPadding,
    algorithms = 0,
    extraDevices = 0,
    packed,
  }: ErofsFixtureOptions = {},
): ErofsFixture => {
  const metadata = Buffer.alloc(METADATA_BLOCKS * blockSize);
  const data: Buffer[] = [];
  let nextBlock = 1 + METADATA_BLOCKS;
  let nextSlot = 1;
  const inodes = new Map<string, number>();
  const inodeOffset = new Map<string, number>();

  const store = (content: Buffer, atEnd = false): number => {
    const block = nextBlock;
    const padded = Buffer.alloc(alignUp(content.length, blockSize));
    content.copy(padded, atEnd ? padded.length - content.length : 0);
    data.push(padded);
    nextBlock += padded.length / blockSize;
    return block;
  };

  const compactIndex = (
    clusters: readonly (
      | Head
      | { readonly distance: number; readonly count?: number }
    )[],
    headerEnd: number,
    { narrow = false, large = false }: { narrow?: boolean; large?: boolean },
  ): Buffer => {
    const lead = Math.min(
      clusters.length,
      (alignUp(headerEnd, 32) - headerEnd) / 4,
    );
    const middle = narrow ? Math.floor((clusters.length - lead) / 16) * 16 : 0;
    const packs: Buffer[] = [];
    const valueBits = Math.max(Math.log2(blockSize), 12);
    const pack = (from: number, capacity: 2 | 16) => {
      const bytes = Buffer.alloc(capacity === 2 ? 8 : 32);
      const entryBits = ((bytes.length - 4) * 8) / capacity;
      const present = clusters.slice(from, from + capacity);
      const first = present.findIndex((cluster) => "block" in cluster);
      let base = 0;
      if (first >= 0) {
        const leading = present[0]!;
        base =
          (present[first] as Head).block -
          (large ? 0 : 1) -
          ("distance" in leading ? (leading.count ?? 0) : 0);
      }
      present.forEach((cluster, index) => {
        const value =
          "block" in cluster
            ? cluster.within | (cluster.type << valueBits)
            : (cluster.count === undefined
                ? cluster.distance
                : cluster.count | 0x800) |
              (2 << valueBits);
        const at = index * entryBits;
        const word = bytes.readUInt32LE(at >>> 3);
        bytes.writeUInt32LE((word | (value << (at & 7))) >>> 0, at >>> 3);
      });
      bytes.writeUInt32LE(base, bytes.length - 4);
      packs.push(bytes);
    };
    for (let at = 0; at < lead; at += 2) pack(at, 2);
    for (let at = lead; at < lead + middle; at += 16) pack(at, 16);
    for (let at = lead + middle; at < clusters.length; at += 2) pack(at, 2);
    return Buffer.concat(packs);
  };

  const compressedBody = (
    storage: Extract<ErofsStorage, { kind: "compressed" }>,
    size: number,
    bodyStart: number,
  ): Buffer => {
    const { index, pieces, large = false, inlineTail = false } = storage;
    const headerEnd = alignUp(bodyStart, 8) + 8;
    const heads: Head[] = [];
    let start = 0;
    let fragment = 0;
    let tail = Buffer.alloc(0);
    for (const [order, piece] of pieces.entries()) {
      const last = order === pieces.length - 1;
      let block = 0;
      let blocks = 1;
      let flags = 0;
      if ("packedAt" in piece) fragment = piece.packedAt;
      else if ("hole" in piece) flags = 1 << 14;
      else {
        const stored =
          "plain" in piece
            ? piece.plain
            : "encoded" in piece
              ? piece.encoded
              : piece.partial;
        if ("partial" in piece) flags = 1 << 15;
        blocks = Math.ceil(stored.length / blockSize);
        if (last && inlineTail) tail = Buffer.from(stored);
        else
          block = store(stored, "encoded" in piece && (incompatible & 1) !== 0);
      }
      heads.push({
        start,
        within: start % blockSize,
        block,
        blocks,
        flags,
        type: "plain" in piece ? 0 : 1,
      });
      start += piece.length;
    }
    const count = Math.ceil(size / blockSize);
    const clusters = Array.from({ length: count }, (_, cluster) => {
      const head = heads.find(
        (candidate) => Math.floor(candidate.start / blockSize) === cluster,
      );
      if (head !== undefined) return head;
      const owner = heads.findLast(
        (candidate) => candidate.start < cluster * blockSize,
      )!;
      const distance = cluster - Math.floor(owner.start / blockSize);
      return large && distance === 1
        ? { distance, count: owner.blocks }
        : { distance };
    });
    const isPacked = pieces.some((piece) => "packedAt" in piece);
    const header = Buffer.alloc(8);
    if (isPacked) header.writeUInt32LE(fragment, 0);
    else header.writeUInt16LE(tail.length, 2);
    header.writeUInt16LE(
      (index === "compact" && storage.narrow === true ? 0x01 : 0) |
        (large ? 0x06 : 0) |
        (inlineTail ? 0x08 : 0) |
        (storage.interlaced === true ? 0x10 : 0) |
        (isPacked ? 0x20 : 0),
      4,
    );
    header[6] = storage.algorithm ?? 0;
    const table =
      index === "compact"
        ? compactIndex(clusters, headerEnd, storage)
        : Buffer.concat([
            Buffer.alloc(8),
            ...clusters.map((cluster) => {
              const record = Buffer.alloc(8);
              if ("block" in cluster) {
                record.writeUInt16LE(cluster.type | cluster.flags, 0);
                record.writeUInt16LE(cluster.within, 2);
                record.writeUInt32LE(cluster.block, 4);
              } else {
                record.writeUInt16LE(2, 0);
                record.writeUInt16LE(
                  cluster.count === undefined
                    ? cluster.distance
                    : cluster.count | 0x800,
                  4,
                );
              }
              return record;
            }),
          ]);
    return Buffer.concat([
      Buffer.alloc(headerEnd - 8 - bodyStart),
      header,
      table,
      tail,
    ]);
  };

  const body = (
    content: Buffer,
    storage: ErofsStorage,
    size: number,
    bodyStart: number,
  ): { layout: number; union: number; bytes: Buffer } => {
    if (storage.kind === "compressed")
      return {
        layout: storage.index === "full" ? 1 : 3,
        union: 1,
        bytes: compressedBody(storage, size, bodyStart),
      };
    if (storage.kind === "packed") {
      const header = Buffer.alloc(8);
      header.writeUInt32LE(storage.offset, 0);
      header[7] = 0x80;
      return {
        layout: 3,
        union: 0,
        bytes: Buffer.concat([
          Buffer.alloc(alignUp(bodyStart, 8) - bodyStart),
          header,
        ]),
      };
    }
    if (storage.kind === "chunks") {
      const { indexed = false, bits = 0, device = 0 } = storage;
      const chunk = blockSize * 2 ** bits;
      const unit = indexed ? 8 : 4;
      const count = Math.ceil(size / chunk);
      const table = Buffer.alloc(count * unit);
      for (let index = 0; index < count; index += 1) {
        const piece = content.subarray(index * chunk, (index + 1) * chunk);
        const block = piece.every((byte) => byte === 0)
          ? NO_ADDRESS
          : store(piece);
        if (indexed) table.writeUInt16LE(device, index * unit + 2);
        table.writeUInt32LE(block, index * unit + (indexed ? 4 : 0));
      }
      return {
        layout: 4,
        union: bits | (indexed ? 0x20 : 0),
        bytes: Buffer.concat([
          Buffer.alloc(alignUp(bodyStart, unit) - bodyStart),
          table,
        ]),
      };
    }
    const { inline = false } = storage;
    if (!inline || content.length === 0)
      return {
        layout: 0,
        union: content.length === 0 ? NO_ADDRESS : store(content),
        bytes: Buffer.alloc(0),
      };
    const cut = Math.floor((content.length - 1) / blockSize) * blockSize;
    return {
      layout: 2,
      union: cut === 0 ? NO_ADDRESS : store(content.subarray(0, cut)),
      bytes: Buffer.from(content.subarray(cut)),
    };
  };

  const writeInode = (
    path: string,
    type: keyof typeof MODES,
    content: Buffer,
    node: Omit<ErofsFixtureNode, "path">,
    slot?: number,
  ): void => {
    const number = slot ?? nextSlot;
    const at = number * SLOT;
    const headerBytes = node.extended === true ? 64 : 32;
    const start = blockSize + at + headerBytes;
    const size = node.size ?? content.length;
    const stored = body(content, node.storage ?? { kind: "flat" }, size, start);
    const mode = MODES[type] | (node.mode ?? 0o644);
    metadata.writeUInt16LE(
      (node.extended === true ? 1 : 0) | (stored.layout << 1),
      at,
    );
    metadata.writeUInt16LE(mode, at + 4);
    metadata.writeUInt32LE(size, at + 8);
    metadata.writeUInt32LE(stored.union, at + 16);
    if (node.extended === true) {
      metadata.writeUInt32LE(100_000, at + 24);
      metadata.writeUInt32LE(200_000, at + 28);
      metadata.writeBigInt64LE(1_600_000_000n, at + 32);
      metadata.writeUInt32LE(1, at + 44);
    } else {
      metadata.writeUInt16LE(1, at + 6);
      metadata.writeUInt16LE(1000, at + 24);
      metadata.writeUInt16LE(2000, at + 26);
    }
    const end = at + headerBytes + stored.bytes.length;
    if (end > metadata.length) throw new Error("EROFS fixture is full");
    stored.bytes.copy(metadata, at + headerBytes);
    if (slot === undefined) nextSlot = Math.ceil(end / SLOT);
    inodes.set(path, number);
    inodeOffset.set(path, blockSize + at);
  };

  const parentOf = (path: string) =>
    path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const directories = [
    "",
    ...nodes.flatMap((node) => (node.directory === true ? [node.path] : [])),
  ];
  for (const path of directories) {
    inodes.set(path, nextSlot);
    nextSlot += 1;
  }
  for (const node of nodes) {
    if (node.directory === true) continue;
    if (node.hardLinkTo !== undefined) {
      inodes.set(node.path, inodes.get(node.hardLinkTo)!);
      continue;
    }
    if (node.fifo === true)
      writeInode(node.path, "fifo", Buffer.alloc(0), node);
    else if (node.target !== undefined)
      writeInode(node.path, "symlink", Buffer.from(node.target), {
        storage: { kind: "flat", inline: true },
        ...node,
      });
    else writeInode(node.path, "file", node.data ?? Buffer.alloc(0), node);
  }
  if (packed !== undefined)
    writeInode("\0packed", "file", packed.data ?? Buffer.alloc(0), packed);
  for (const path of directories) {
    const entries = [
      { name: Buffer.from("."), inode: inodes.get(path)! },
      { name: Buffer.from(".."), inode: inodes.get(parentOf(path))! },
      ...nodes
        .filter((node) => node.path !== "" && parentOf(node.path) === path)
        .map((node) => ({
          name:
            node.name ??
            Buffer.from(node.path.slice(node.path.lastIndexOf("/") + 1)),
          inode: inodes.get(node.path)!,
        })),
    ];
    const records = Buffer.alloc(entries.length * 12);
    let nameAt = records.length;
    entries.forEach(({ name, inode }, index) => {
      records.writeBigUInt64LE(BigInt(inode), index * 12);
      records.writeUInt16LE(nameAt, index * 12 + 8);
      nameAt += name.length;
    });
    writeInode(
      path,
      "directory",
      Buffer.concat([records, ...entries.map(({ name }) => name)]),
      { mode: 0o755 },
      inodes.get(path)!,
    );
  }

  const superblock = Buffer.alloc(blockSize);
  superblock.writeUInt32LE(0xe0f5e1e2, SUPERBLOCK);
  superblock[SUPERBLOCK + 12] = Math.log2(blockSize);
  superblock.writeUInt16LE(inodes.get("")!, SUPERBLOCK + 14);
  superblock.writeBigUInt64LE(BigInt(inodes.size), SUPERBLOCK + 16);
  superblock.writeBigUInt64LE(1_230_768_000n, SUPERBLOCK + 24);
  superblock.writeUInt32LE(nextBlock, SUPERBLOCK + 36);
  superblock.writeUInt32LE(1, SUPERBLOCK + 40);
  superblock.write("00112233445566778899aabbccddeeff", SUPERBLOCK + 48, "hex");
  superblock.write("vendor", SUPERBLOCK + 64, "latin1");
  superblock.writeUInt32LE(incompatible, SUPERBLOCK + 80);
  superblock.writeUInt16LE(algorithms, SUPERBLOCK + 84);
  superblock.writeUInt16LE(extraDevices, SUPERBLOCK + 86);
  superblock.writeBigUInt64LE(
    BigInt(inodes.get("\0packed") ?? 0),
    SUPERBLOCK + 96,
  );
  return {
    bytes: Buffer.concat([superblock, metadata, ...data]),
    inodeOffset,
    inodes,
  };
};
