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

export interface Ext4Segment {
  readonly offset: number | null;
  readonly length: number;
}

interface BlockRun {
  readonly start: number;
  readonly count: number;
  readonly physical: number | null;
}

class BlockRuns {
  readonly runs: BlockRun[] = [];

  constructor(
    private readonly inode: Ext4Inode,
    private readonly superblock: Ext4Superblock,
  ) {}

  get end(): number {
    const last = this.runs.at(-1);
    return last === undefined ? 0 : last.start + last.count;
  }

  add(start: number, count: number, physical: number | null): void {
    const { inode, superblock } = this;
    if (count === 0 || start < this.end)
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
    const last = this.runs.at(-1);
    if (
      last !== undefined &&
      start === this.end &&
      (physical === null
        ? last.physical === null
        : last.physical !== null && last.physical + last.count === physical)
    )
      this.runs[this.runs.length - 1] = { ...last, count: last.count + count };
    else this.runs.push({ start, count, physical });
  }

  segments(): Ext4Segment[] {
    const { blockSize } = this.superblock;
    const { size } = this.inode;
    const segments: Ext4Segment[] = [];
    let position = 0;
    const append = (end: number, offset: number | null) => {
      const length = Math.min(end, size) - position;
      if (length <= 0) return;
      const last = segments.at(-1);
      if (offset === null && last?.offset === null)
        segments[segments.length - 1] = {
          offset: null,
          length: last.length + length,
        };
      else segments.push({ offset, length });
      position += length;
    };
    for (const { start, count, physical } of this.runs) {
      append(start * blockSize, null);
      append(
        (start + count) * blockSize,
        physical === null ? null : physical * blockSize,
      );
    }
    append(size, null);
    return segments;
  }
}

interface Mapping {
  readonly inode: Ext4Inode;
  readonly runs: BlockRuns;
}

export interface Ext4VolumeSource {
  readonly fileSize: number;
  readonly read: (offset: number, length: number) => Promise<Buffer>;
  readonly chargeMapping: (bytes: number) => void;
}

export class Ext4Volume {
  readonly #inodeTables = new Map<number, number>();

  constructor(
    readonly superblock: Ext4Superblock,
    private readonly source: Ext4VolumeSource,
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

  async segments(inode: Ext4Inode): Promise<readonly Ext4Segment[]> {
    if (inode.size === 0) return [];
    if (inode.inlineData)
      throw ext4Unsupported(
        `inode ${String(inode.number)} keeps its content inside the inode (inline_data), which this reader does not decode`,
        inode.offset + 0x20,
        "i_flags",
      );
    const runs = new BlockRuns(inode, this.superblock);
    if (inode.usesExtents)
      await this.#extents({ inode, runs }, inode.map, inode.offset + 0x28);
    else await this.#blockMap(inode, runs);
    return runs.segments();
  }

  async read(offset: number, length: number, field: string): Promise<Buffer> {
    const { fileSize } = this.source;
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

  async #extents(
    { inode, runs }: Mapping,
    bytes: Buffer,
    offset: number,
    expectedDepth?: number,
  ): Promise<void> {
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
    for (let index = 1; index <= count; index += 1) {
      const at = index * EXTENT_RECORD_BYTES;
      const start = node.u32(at);
      if (depth > 0) {
        const block = node.u32(at + 4) + node.u16(at + 8) * 2 ** 32;
        await this.#extents(
          { inode, runs },
          await this.#mappingBlock(block, inode),
          block * this.superblock.blockSize,
          depth - 1,
        );
        continue;
      }
      const length = node.u16(at + 4);
      const unwritten = length > UNWRITTEN_EXTENT_BASE;
      runs.add(
        start,
        unwritten ? length - UNWRITTEN_EXTENT_BASE : length,
        unwritten ? null : node.u32(at + 8) + node.u16(at + 6) * 2 ** 32,
      );
    }
  }

  async #blockMap(inode: Ext4Inode, runs: BlockRuns): Promise<void> {
    const { blockSize } = this.superblock;
    const needed = Math.ceil(inode.size / blockSize);
    const perBlock = blockSize / 4;
    const slots = ext4Fields(inode.map);
    let next = 0;
    const visit = async (block: number, level: number): Promise<void> => {
      if (block === 0) {
        next += perBlock ** level;
        return;
      }
      if (level === 0) {
        runs.add(next, 1, block);
        next += 1;
        return;
      }
      const pointers = ext4Fields(await this.#mappingBlock(block, inode));
      for (let at = 0; at < blockSize && next < needed; at += 4)
        await visit(pointers.u32(at), level - 1);
    };
    for (
      let slot = 0;
      slot < DIRECT_BLOCKS + INDIRECTION_LEVELS && next < needed;
      slot += 1
    )
      await visit(slots.u32(slot * 4), Math.max(0, slot - DIRECT_BLOCKS + 1));
  }
}
