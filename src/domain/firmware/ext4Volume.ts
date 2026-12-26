import type { FilesystemImageSource } from "../filesystemImage.js";
import { truncatedInput } from "../parseFailure.js";
import {
  EXT4_FORMAT,
  ext4DescriptorOffset,
  ext4Fields,
  ext4Malformed,
  ext4Unsupported,
  parseExt4Inode,
  type Ext4Inode,
  type Ext4Superblock,
} from "./ext4Image.js";

const EXTENT_MAGIC = 0xf30a;
const EXTENT_RECORD_BYTES = 12;
const MAXIMUM_EXTENT_DEPTH = 5;
const UNWRITTEN_EXTENT_BASE = 32_768;
const DIRECT_BLOCKS = 12;
const INDIRECTION_LEVELS = 3;
const POINTER_BYTES = 4;

export interface Ext4Segment {
  readonly offset: number | null;
  readonly length: number;
}

interface BlockRun {
  readonly start: number;
  readonly count: number;
  readonly physical: number | null;
}

interface BlockMapWalk {
  readonly inode: Ext4Inode;
  readonly needed: number;
  next: number;
}

class SegmentJoiner {
  #finished: Ext4Segment[] = [];
  #pending: Ext4Segment | undefined;
  #position = 0;
  #endBlock = 0;

  constructor(
    private readonly inode: Ext4Inode,
    private readonly superblock: Ext4Superblock,
  ) {}

  add({ start, count, physical }: BlockRun): void {
    const { inode, superblock } = this;
    if (count === 0 || start < this.#endBlock)
      throw ext4Malformed(
        `inode ${String(inode.number)} maps file block ${String(start)} out of order`,
        inode.offset,
        "i_block",
      );
    if (
      physical !== null &&
      (physical === 0 || physical + count > superblock.blockCount)
    )
      throw ext4Malformed(
        `inode ${String(inode.number)} maps blocks ${String(physical)} to ${String(physical + count - 1)}, outside the filesystem`,
        inode.offset,
        "i_block",
      );
    const { blockSize } = superblock;
    this.#endBlock = start + count;
    this.#extend(start * blockSize, null);
    this.#extend(
      this.#endBlock * blockSize,
      physical === null ? null : physical * blockSize,
    );
  }

  finish(): void {
    this.#extend(this.inode.size, null);
    if (this.#pending !== undefined) this.#finished.push(this.#pending);
  }

  take(): readonly Ext4Segment[] {
    const finished = this.#finished;
    this.#finished = [];
    return finished;
  }

  #extend(end: number, offset: number | null): void {
    const length = Math.min(end, this.inode.size) - this.#position;
    if (length <= 0) return;
    this.#position += length;
    const pending = this.#pending;
    const continues =
      pending !== undefined &&
      (pending.offset === null
        ? offset === null
        : pending.offset + pending.length === offset);
    if (pending !== undefined && !continues) this.#finished.push(pending);
    this.#pending = continues
      ? { offset: pending.offset, length: pending.length + length }
      : { offset, length };
  }
}

export class Ext4Volume {
  readonly #inodeTables = new Map<number, number>();

  constructor(
    readonly superblock: Ext4Superblock,
    private readonly source: FilesystemImageSource,
  ) {}

  async inode(number: number): Promise<Ext4Inode> {
    const { superblock } = this;
    if (number < 1 || number > superblock.inodeCount)
      throw ext4Malformed(
        `inode ${String(number)} is outside the ${String(superblock.inodeCount)} declared inodes`,
        0,
        "inode",
      );
    const group = Math.floor((number - 1) / superblock.inodesPerGroup);
    const index = (number - 1) % superblock.inodesPerGroup;
    const table = await this.#inodeTable(group);
    const offset = table * superblock.blockSize + index * superblock.inodeBytes;
    const bytes = await this.read(offset, superblock.inodeBytes, "inode");
    return parseExt4Inode(bytes, number, offset, superblock);
  }

  async *segments(inode: Ext4Inode): AsyncGenerator<Ext4Segment> {
    if (inode.size === 0) return;
    if (inode.inlineData)
      throw ext4Unsupported(
        `inode ${String(inode.number)} keeps its content inside the inode (inline_data), which this reader does not decode`,
        inode.offset + 0x20,
        "i_flags",
      );
    const joiner = new SegmentJoiner(inode, this.superblock);
    const mapped = inode.usesExtents
      ? this.#extents(inode, inode.map, inode.offset + 0x28)
      : this.#blockMap(inode);
    for await (const runs of mapped) {
      for (const run of runs) joiner.add(run);
      for (const segment of joiner.take()) yield segment;
    }
    joiner.finish();
    for (const segment of joiner.take()) yield segment;
  }

  async read(offset: number, length: number, field: string): Promise<Buffer> {
    const { fileSize } = this.source;
    const { blockCount, blockSize } = this.superblock;
    const filesystemEnd = blockCount * blockSize;
    if (offset + length > filesystemEnd)
      throw ext4Malformed(
        `ext4 ${field} at bytes ${String(offset)} to ${String(offset + length - 1)} is outside the filesystem, which ends at byte ${String(filesystemEnd)}`,
        offset,
        field,
      );
    if (offset + length > fileSize)
      throw truncatedInput(
        EXT4_FORMAT,
        `ext4 ${field} at bytes ${String(offset)} to ${String(offset + length - 1)} is past the ${String(fileSize)} available image bytes`,
        {
          offset,
          field,
          extent: {
            availableBytes: Math.max(0, fileSize - offset),
            requiredBytes: length,
          },
        },
      );
    return this.source.read(offset, length);
  }

  async #inodeTable(group: number): Promise<number> {
    const known = this.#inodeTables.get(group);
    if (known !== undefined) return known;
    const { superblock } = this;
    const offset = ext4DescriptorOffset(superblock, group);
    const bytes = ext4Fields(
      await this.read(offset, superblock.descriptorBytes, "group descriptor"),
    );
    const table =
      bytes.u32(8) +
      (superblock.descriptorBytes >= 64 ? bytes.u32(0x28) * 2 ** 32 : 0);
    if (table === 0 || table >= superblock.blockCount)
      throw ext4Malformed(
        `block group ${String(group)} puts its inode table at block ${String(table)}`,
        offset + 8,
        "bg_inode_table",
      );
    this.#inodeTables.set(group, table);
    return table;
  }

  async #mappingBlock(block: number, inode: Ext4Inode): Promise<Buffer> {
    const { blockSize, blockCount } = this.superblock;
    if (block === 0 || block >= blockCount)
      throw ext4Malformed(
        `inode ${String(inode.number)} keeps its block map in block ${String(block)}, outside the filesystem`,
        inode.offset,
        "i_block",
      );
    this.source.chargeMapping(blockSize);
    return this.read(block * blockSize, blockSize, "block map");
  }

  async *#extents(
    inode: Ext4Inode,
    bytes: Buffer,
    offset: number,
    expectedDepth?: number,
  ): AsyncGenerator<readonly BlockRun[]> {
    const node = ext4Fields(bytes);
    const count = node.u16(2);
    const depth = node.u16(6);
    if (
      node.u16(0) !== EXTENT_MAGIC ||
      depth > MAXIMUM_EXTENT_DEPTH ||
      (expectedDepth !== undefined && depth !== expectedDepth) ||
      (count + 1) * EXTENT_RECORD_BYTES > bytes.length
    )
      throw ext4Malformed(
        `inode ${String(inode.number)} has an invalid extent header at byte ${String(offset)}`,
        offset,
        "extent_header",
      );
    const runs: BlockRun[] = [];
    for (let index = 1; index <= count; index += 1) {
      const at = index * EXTENT_RECORD_BYTES;
      const start = node.u32(at);
      if (depth > 0) {
        const block = node.u32(at + 4) + node.u16(at + 8) * 2 ** 32;
        yield* this.#extents(
          inode,
          await this.#mappingBlock(block, inode),
          block * this.superblock.blockSize,
          depth - 1,
        );
        continue;
      }
      const length = node.u16(at + 4);
      const unwritten = length > UNWRITTEN_EXTENT_BASE;
      runs.push({
        start,
        count: unwritten ? length - UNWRITTEN_EXTENT_BASE : length,
        physical: unwritten
          ? null
          : node.u32(at + 8) + node.u16(at + 6) * 2 ** 32,
      });
    }
    yield runs;
  }

  async *#blockMap(inode: Ext4Inode): AsyncGenerator<readonly BlockRun[]> {
    const walk: BlockMapWalk = {
      inode,
      needed: Math.ceil(inode.size / this.superblock.blockSize),
      next: 0,
    };
    const singles = DIRECT_BLOCKS * POINTER_BYTES;
    yield* this.#pointers(walk, inode.map.subarray(0, singles), 0);
    for (let level = 1; level <= INDIRECTION_LEVELS; level += 1) {
      const at = singles + (level - 1) * POINTER_BYTES;
      yield* this.#pointers(
        walk,
        inode.map.subarray(at, at + POINTER_BYTES),
        level,
      );
    }
  }

  async *#pointers(
    walk: BlockMapWalk,
    bytes: Buffer,
    level: number,
  ): AsyncGenerator<readonly BlockRun[]> {
    const { blockSize } = this.superblock;
    const pointers = ext4Fields(bytes);
    const runs: BlockRun[] = [];
    for (
      let at = 0;
      at < bytes.length && walk.next < walk.needed;
      at += POINTER_BYTES
    ) {
      const block = pointers.u32(at);
      if (block === 0) walk.next += (blockSize / POINTER_BYTES) ** level;
      else if (level === 0)
        runs.push({ start: walk.next++, count: 1, physical: block });
      else
        yield* this.#pointers(
          walk,
          await this.#mappingBlock(block, walk.inode),
          level - 1,
        );
    }
    yield runs;
  }
}
