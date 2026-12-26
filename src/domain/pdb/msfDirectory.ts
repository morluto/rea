import { BinaryReader } from "../binaryContainer.js";
import { malformedInput } from "../parseFailure.js";
import {
  MSF_INDEX_BYTES,
  msfBlocksFor,
  PDB_FORMAT,
  type MsfSuperblock,
} from "./msfSuperblock.js";

const NIL_STREAM_BYTES = 0xffffffff;

export interface MsfByteRange {
  readonly offset: number;
  readonly length: number;
}

export interface MsfStream {
  readonly bytes: number | null;
  readonly blocks: Uint32Array;
}

export class MsfBlockClaims {
  readonly #claimed: Uint8Array;

  constructor(readonly superblock: MsfSuperblock) {
    this.#claimed = new Uint8Array(superblock.blockCount);
  }

  claim(block: number, owner: string): void {
    const { blockCount, blockSize } = this.superblock;
    if (block >= blockCount)
      throw malformedInput(
        PDB_FORMAT,
        `${owner} names block ${String(block)}, past the last of ${String(blockCount)} blocks.`,
        { field: owner },
      );
    const interval = block % blockSize;
    if (block === 0 || interval === 1 || interval === 2)
      throw malformedInput(
        PDB_FORMAT,
        `${owner} names block ${String(block)}, which is reserved for the superblock or a free block map.`,
        { field: owner },
      );
    if (this.#claimed[block] === 1)
      throw malformedInput(
        PDB_FORMAT,
        `${owner} names block ${String(block)}, which another part of the container already uses.`,
        { field: owner },
      );
    this.#claimed[block] = 1;
  }
}

const readBlockIndexes = (
  reader: BinaryReader,
  claims: MsfBlockClaims,
  {
    owner,
    offset,
    count,
  }: {
    readonly owner: string;
    readonly offset: number;
    readonly count: number;
  },
): Uint32Array => {
  const blocks = new Uint32Array(count);
  for (let index = 0; index < count; index++) {
    const block = reader.u32(offset + index * MSF_INDEX_BYTES);
    claims.claim(block, owner);
    blocks[index] = block;
  }
  return blocks;
};

export const msfBlockMapRange = (
  superblock: MsfSuperblock,
  claims: MsfBlockClaims,
): MsfByteRange => {
  claims.claim(superblock.blockMapBlock, "BlockMapAddr");
  return {
    offset: superblock.blockMapBlock * superblock.blockSize,
    length:
      msfBlocksFor(superblock.directoryBytes, superblock.blockSize) *
      MSF_INDEX_BYTES,
  };
};

export const parseMsfBlockMap = (
  superblock: MsfSuperblock,
  bytes: Buffer,
  claims: MsfBlockClaims,
): MsfStream => ({
  bytes: superblock.directoryBytes,
  blocks: readBlockIndexes(new BinaryReader(bytes, true, PDB_FORMAT), claims, {
    owner: "stream directory",
    offset: 0,
    count: msfBlocksFor(superblock.directoryBytes, superblock.blockSize),
  }),
});

export class MsfStreamTable {
  readonly #sizes: Uint32Array;
  readonly #starts: Uint32Array;
  readonly #blocks: Uint32Array;

  constructor(sizes: Uint32Array, starts: Uint32Array, blocks: Uint32Array) {
    this.#sizes = sizes;
    this.#starts = starts;
    this.#blocks = blocks;
  }

  get count(): number {
    return this.#sizes.length;
  }

  bytes(index: number): number | null | undefined {
    const size = this.#sizes[index];
    if (size === undefined) return undefined;
    return size === NIL_STREAM_BYTES ? null : size;
  }

  stream(index: number): MsfStream | undefined {
    const bytes = this.bytes(index);
    if (bytes === undefined) return undefined;
    return {
      bytes,
      blocks: this.#blocks.subarray(
        this.#starts[index]!,
        this.#starts[index + 1]!,
      ),
    };
  }
}

export const parseMsfDirectory = (
  superblock: MsfSuperblock,
  bytes: Buffer,
  claims: MsfBlockClaims,
): MsfStreamTable => {
  const reader = new BinaryReader(bytes, true, PDB_FORMAT);
  const count = reader.u32(0);
  const sizesEnd = MSF_INDEX_BYTES + count * MSF_INDEX_BYTES;
  if (sizesEnd > bytes.length)
    throw malformedInput(
      PDB_FORMAT,
      `MSF stream directory declares ${String(count)} streams, more than its ${String(bytes.length)} bytes hold.`,
      { field: "NumStreams" },
    );
  const sizes = new Uint32Array(count);
  const starts = new Uint32Array(count + 1);
  const indexBytes = bytes.length - sizesEnd;
  const blocks = new Uint32Array(indexBytes / MSF_INDEX_BYTES);
  let at = sizesEnd;
  let used = 0;
  for (let index = 0; index < count; index++) {
    const size = reader.u32(MSF_INDEX_BYTES + index * MSF_INDEX_BYTES);
    const owner = `stream[${String(index)}]`;
    const blockCount =
      size === NIL_STREAM_BYTES ? 0 : msfBlocksFor(size, superblock.blockSize);
    if (at + blockCount * MSF_INDEX_BYTES > bytes.length)
      throw malformedInput(
        PDB_FORMAT,
        `${owner} of ${String(size)} bytes needs ${String(blockCount)} block indexes, more than the stream directory still holds.`,
        { field: owner },
      );
    sizes[index] = size;
    starts[index] = used;
    for (let block = 0; block < blockCount; block++) {
      const value = reader.u32(at + block * MSF_INDEX_BYTES);
      claims.claim(value, owner);
      blocks[used++] = value;
    }
    at += blockCount * MSF_INDEX_BYTES;
  }
  starts[count] = used;
  if (at !== bytes.length)
    throw malformedInput(
      PDB_FORMAT,
      `MSF stream directory has ${String(bytes.length - at)} bytes after the block indexes its stream sizes require.`,
      { field: "NumDirectoryBytes" },
    );
  return new MsfStreamTable(sizes, starts, blocks.subarray(0, used));
};

export function* msfStreamRanges(
  stream: MsfStream,
  blockSize: number,
  { offset: start, length }: MsfByteRange,
): Generator<MsfByteRange, void, undefined> {
  const end = start + length;
  let at = start;
  while (at < end) {
    const first = Math.floor(at / blockSize);
    let last = first;
    while (
      (last + 1) * blockSize < end &&
      stream.blocks[last + 1] === stream.blocks[last]! + 1
    )
      last++;
    const stop = Math.min(end, (last + 1) * blockSize);
    yield {
      offset: stream.blocks[first]! * blockSize + (at % blockSize),
      length: stop - at,
    };
    at = stop;
  }
}
