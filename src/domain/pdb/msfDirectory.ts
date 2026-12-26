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

export const parseMsfDirectory = (
  superblock: MsfSuperblock,
  bytes: Buffer,
  claims: MsfBlockClaims,
): readonly MsfStream[] => {
  const reader = new BinaryReader(bytes, true, PDB_FORMAT);
  const count = reader.u32(0);
  const sizesEnd = MSF_INDEX_BYTES + count * MSF_INDEX_BYTES;
  if (sizesEnd > bytes.length)
    throw malformedInput(
      PDB_FORMAT,
      `MSF stream directory declares ${String(count)} streams, more than its ${String(bytes.length)} bytes hold.`,
      { field: "NumStreams" },
    );
  const streams: MsfStream[] = [];
  let at = sizesEnd;
  for (let index = 0; index < count; index++) {
    const size = reader.u32(MSF_INDEX_BYTES + index * MSF_INDEX_BYTES);
    const owner = `stream[${String(index)}]`;
    const nil = size === NIL_STREAM_BYTES;
    const blocks = nil ? 0 : msfBlocksFor(size, superblock.blockSize);
    if (at + blocks * MSF_INDEX_BYTES > bytes.length)
      throw malformedInput(
        PDB_FORMAT,
        `${owner} of ${String(size)} bytes needs ${String(blocks)} block indexes, more than the stream directory still holds.`,
        { field: owner },
      );
    streams.push({
      bytes: nil ? null : size,
      blocks: readBlockIndexes(reader, claims, {
        owner,
        offset: at,
        count: blocks,
      }),
    });
    at += blocks * MSF_INDEX_BYTES;
  }
  if (at !== bytes.length)
    throw malformedInput(
      PDB_FORMAT,
      `MSF stream directory has ${String(bytes.length - at)} bytes after the block indexes its stream sizes require.`,
      { field: "NumDirectoryBytes" },
    );
  return streams;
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
