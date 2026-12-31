const SUPERBLOCK = 1024;
const INODE_BYTES = 128;
const INODES = 64;
const FIRST_FREE_INODE = 11;

type Node =
  | { readonly type: "file"; readonly blocks: FileBlocks }
  | { readonly type: "directory"; readonly entries: readonly Ext4Record[] }
  | { readonly type: "symlink"; readonly target: string }
  | { readonly type: "fifo" };

export type FileBlocks =
  | Buffer
  | { readonly size: number; readonly runs: readonly Ext4Run[] };

export interface Ext4Run {
  readonly start: number;
  readonly data?: Buffer;
  readonly unwritten?: number;
}

export interface Ext4Record {
  readonly name: string | Buffer;
  readonly inode: number;
}

export interface Ext4FixtureNode {
  readonly path: string;
  readonly data?: FileBlocks;
  readonly target?: string;
  readonly directory?: true;
  readonly fifo?: true;
  readonly hardLinkTo?: string;
  readonly name?: Buffer;
  readonly mode?: number;
  readonly flags?: number;
  readonly attributeSectors?: number;
}

export interface Ext4FixtureOptions {
  readonly blockSize?: 1024 | 4096;
  readonly firstDataBlock?: 0 | 1;
  readonly blocks?: number;
  readonly mapping?: "extents" | "nested-extents" | "blocks";
  readonly incompatible?: number;
  readonly readOnlyCompatible?: number;
  readonly state?: number;
  readonly descriptorBytes?: 32 | 64;
}

export interface Ext4Fixture {
  readonly bytes: Buffer;
  readonly inodes: ReadonlyMap<string, number>;
  readonly inodeOffset: (inode: number) => number;
  readonly directoryOffset: ReadonlyMap<string, number>;
}

const MODES = {
  fifo: 0x1000,
  directory: 0x4000,
  file: 0x8000,
  symlink: 0xa000,
};

export const buildExt4Image = (
  nodes: readonly Ext4FixtureNode[],
  {
    blockSize = 1024,
    firstDataBlock = blockSize === 1024 ? 1 : 0,
    blocks = 512,
    mapping = "extents",
    incompatible = 0,
    readOnlyCompatible = 0,
    state = 1,
    descriptorBytes = 32,
  }: Ext4FixtureOptions = {},
): Ext4Fixture => {
  const bytes = Buffer.alloc(blocks * blockSize);
  const superblockBlock = blockSize === 1024 ? 1 : 0;
  const descriptor = (superblockBlock + 1) * blockSize;
  const inodeTable = superblockBlock + 2;
  let nextBlock = inodeTable + Math.ceil((INODES * INODE_BYTES) / blockSize);
  let nextInode = FIRST_FREE_INODE;
  const allocate = (count = 1): number => {
    const block = nextBlock;
    nextBlock += count;
    if (nextBlock > blocks) throw new Error("ext4 fixture is full");
    return block;
  };
  const inodeOffset = (inode: number) =>
    inodeTable * blockSize + (inode - 1) * INODE_BYTES;
  const inodes = new Map<string, number>([["", 2]]);
  const directoryOffset = new Map<string, number>();
  const children = new Map<string, Ext4Record[]>([["", []]]);

  bytes.writeUInt32LE(INODES, SUPERBLOCK);
  bytes.writeUInt32LE(blocks, SUPERBLOCK + 4);
  bytes.writeUInt32LE(firstDataBlock, SUPERBLOCK + 0x14);
  bytes.writeUInt32LE(Math.log2(blockSize / 1024), SUPERBLOCK + 0x18);
  if ((readOnlyCompatible & 0x200) !== 0)
    bytes.writeUInt32LE(Math.log2(blockSize / 1024) + 4, SUPERBLOCK + 0x1c);

  bytes.writeUInt32LE(8 * blockSize, SUPERBLOCK + 0x20);
  if ((readOnlyCompatible & 0x200) !== 0)
    bytes.writeUInt32LE(blockSize / 2, SUPERBLOCK + 0x24);
  bytes.writeUInt32LE(INODES, SUPERBLOCK + 0x28);
  bytes.writeUInt16LE(0xef53, SUPERBLOCK + 0x38);
  bytes.writeUInt16LE(state, SUPERBLOCK + 0x3a);
  bytes.writeUInt32LE(1, SUPERBLOCK + 0x4c);
  bytes.writeUInt16LE(INODE_BYTES, SUPERBLOCK + 0x58);
  bytes.writeUInt32LE(
    0x02 |
      (mapping === "blocks" ? 0 : 0x40) |
      (descriptorBytes === 64 ? 0x80 : 0) |
      incompatible,
    SUPERBLOCK + 0x60,
  );
  bytes.writeUInt32LE(readOnlyCompatible, SUPERBLOCK + 0x64);
  bytes.write("00112233445566778899aabbccddeeff", SUPERBLOCK + 0x68, "hex");
  bytes.write("vendor", SUPERBLOCK + 0x78, "latin1");
  bytes.write("/vendor", SUPERBLOCK + 0x88, "latin1");
  bytes.writeUInt16LE(descriptorBytes, SUPERBLOCK + 0xfe);
  bytes.writeUInt32LE(inodeTable, descriptor + 8);

  const extentHeader = (at: number, count: number, depth: number) => {
    bytes.writeUInt16LE(0xf30a, at);
    bytes.writeUInt16LE(count, at + 2);
    bytes.writeUInt16LE(depth, at + 6);
  };
  const mapRuns = (map: number, runs: readonly Ext4Run[]) => {
    const placed = runs.map(({ start, data, unwritten }) => {
      const count = unwritten ?? Math.ceil(data!.length / blockSize);
      const physical = allocate(count);
      if (data === undefined)
        bytes.fill(0x55, physical * blockSize, (physical + count) * blockSize);
      else data.copy(bytes, physical * blockSize);
      return { start, count, physical, unwritten: unwritten !== undefined };
    });
    if (mapping === "blocks") {
      const indirect = allocate();
      for (const { start, count, physical } of placed)
        for (let index = 0; index < count; index += 1) {
          const logical = start + index;
          if (logical < 12)
            bytes.writeUInt32LE(physical + index, map + logical * 4);
          else {
            bytes.writeUInt32LE(indirect, map + 48);
            bytes.writeUInt32LE(
              physical + index,
              indirect * blockSize + (logical - 12) * 4,
            );
          }
        }
      return;
    }
    let leaf = map;
    if (mapping === "nested-extents") {
      const block = allocate();
      extentHeader(map, 1, 1);
      bytes.writeUInt32LE(block, map + 16);
      leaf = block * blockSize;
    }
    extentHeader(leaf, placed.length, 0);
    for (const [index, run] of placed.entries()) {
      const at = leaf + (index + 1) * 12;
      bytes.writeUInt32LE(run.start, at);
      bytes.writeUInt16LE(run.count + (run.unwritten ? 32_768 : 0), at + 4);
      bytes.writeUInt32LE(run.physical, at + 8);
    }
  };
  const writeInode = (
    inode: number,
    node: Node,
    {
      mode = 0o644,
      flags = 0,
      attributeSectors = 0,
    }: Pick<Ext4FixtureNode, "mode" | "flags" | "attributeSectors">,
  ): number | undefined => {
    const at = inodeOffset(inode);
    const map = at + 0x28;
    bytes.writeUInt16LE(MODES[node.type] | mode, at);
    bytes.writeUInt16LE(1000, at + 2);
    bytes.writeInt32LE(1_230_768_000, at + 0x10);
    bytes.writeUInt16LE(2000, at + 0x18);
    bytes.writeUInt16LE(1, at + 0x1a);
    const finish = (size: number, mapped: boolean) => {
      bytes.writeUInt32LE(size, at + 4);
      bytes.writeUInt32LE(
        (mapped ? blockSize / 512 : 0) + attributeSectors,
        at + 0x1c,
      );
      if (attributeSectors > 0) bytes.writeUInt32LE(allocate(), at + 0x68);
      bytes.writeUInt32LE(
        ((mapped && mapping !== "blocks" ? 0x80000 : 0) | flags) >>> 0,
        at + 0x20,
      );
    };
    if (node.type === "fifo") return void finish(0, false);
    if (node.type === "symlink") {
      const target = Buffer.from(node.target);
      if (target.length < 60) target.copy(bytes, map);
      else mapRuns(map, [{ start: 0, data: target }]);
      return void finish(target.length, target.length >= 60);
    }
    if (node.type === "file") {
      const content = node.blocks;
      const { size, runs } = Buffer.isBuffer(content)
        ? {
            size: content.length,
            runs: content.length === 0 ? [] : [{ start: 0, data: content }],
          }
        : content;
      if (runs.length > 0 || size > 0) mapRuns(map, runs);
      return void finish(size, size > 0);
    }
    const data = Buffer.alloc(blockSize);
    let offset = 0;
    for (const [index, entry] of node.entries.entries()) {
      const name = Buffer.from(entry.name);
      const last = index === node.entries.length - 1;
      const length = last
        ? blockSize - offset
        : 8 + Math.ceil(name.length / 4) * 4;
      data.writeUInt32LE(entry.inode, offset);
      data.writeUInt16LE(length, offset + 4);
      data[offset + 6] = name.length;
      name.copy(data, offset + 8);
      offset += length;
    }
    const start = nextBlock;
    mapRuns(map, [{ start: 0, data }]);
    finish(blockSize, true);
    return start * blockSize;
  };

  const parentOf = (path: string) =>
    path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  for (const node of nodes) {
    const inode =
      node.hardLinkTo === undefined
        ? nextInode++
        : inodes.get(node.hardLinkTo)!;
    inodes.set(node.path, inode);
    if (node.directory === true) children.set(node.path, []);
    children.get(parentOf(node.path))!.push({
      inode,
      name: node.name ?? node.path.slice(node.path.lastIndexOf("/") + 1),
    });
    if (node.directory === true || node.hardLinkTo !== undefined) continue;
    writeInode(
      inode,
      node.fifo === true
        ? { type: "fifo" }
        : node.target === undefined
          ? { type: "file", blocks: node.data ?? Buffer.alloc(0) }
          : { type: "symlink", target: node.target },
      node,
    );
  }
  for (const [path, entries] of children) {
    const inode = inodes.get(path)!;
    const node = nodes.find((candidate) => candidate.path === path);
    directoryOffset.set(
      path,
      writeInode(
        inode,
        {
          type: "directory",
          entries: [
            { name: ".", inode },
            { name: "..", inode: inodes.get(parentOf(path))! },
            ...entries,
          ],
        },
        { mode: 0o755, ...node },
      )!,
    );
  }
  return { bytes, inodes, inodeOffset, directoryOffset };
};
