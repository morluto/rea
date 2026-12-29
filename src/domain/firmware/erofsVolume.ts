import type { FilesystemImageSource } from "../filesystemImage.js";
import { truncatedInput } from "../parseFailure.js";
import {
  EROFS_CLUSTER,
  ErofsClusterIndex,
  readErofsClusterMap,
  type ErofsClusterHead,
  type ErofsClusterMap,
} from "./erofsClusterIndex.js";
import {
  EROFS_ALGORITHMS,
  EROFS_FORMAT,
  EROFS_LAYOUT,
  EROFS_NO_ADDRESS,
  erofsFields,
  erofsMalformed,
  erofsUnsupported,
  readErofsInode,
  type ErofsAlgorithm,
  type ErofsInode,
  type ErofsSuperblock,
} from "./erofsImage.js";

const LONGEST_COMPRESSED_BYTES = 1024 * 1024;
const LONGEST_DECODED_BYTES = 12 * 1024 * 1024;
const CHUNK_BITS_MASK = 0x1f;
const CHUNK_INDEXES = 0x20;
const KNOWN_CHUNK_BITS = 0x3f;
const CHUNK_READ_ENTRIES = 8192;

export type ErofsExtent = {
  readonly start: number;
  readonly length: number;
} & (
  | { readonly kind: "stored"; readonly offset: number }
  | { readonly kind: "hole" }
  | { readonly kind: "packed"; readonly offset: number }
  | {
      readonly kind: "compressed";
      readonly offset: number;
      readonly storedBytes: number;
      readonly algorithm: ErofsAlgorithm;
      readonly partial: boolean;
    }
);

interface PendingHead {
  readonly head: ErofsClusterHead;
  readonly followed: boolean;
  readonly storedBlocks: number | undefined;
}

export class ErofsVolume {
  constructor(
    readonly superblock: ErofsSuperblock,
    private readonly source: FilesystemImageSource,
  ) {}

  inode(number: number): Promise<ErofsInode> {
    return readErofsInode(this.superblock, number, (...range) =>
      this.read(...range),
    );
  }

  extents(inode: ErofsInode, from = 0): AsyncGenerator<ErofsExtent> {
    if (inode.layout === EROFS_LAYOUT.chunked) return this.#chunks(inode, from);
    return inode.layout === EROFS_LAYOUT.compressedFull ||
      inode.layout === EROFS_LAYOUT.compressedCompact
      ? this.#compressed(inode, from)
      : this.#flat(inode);
  }

  async chargeIndex(inode: ErofsInode): Promise<void> {
    if (inode.layout === EROFS_LAYOUT.chunked) {
      const { count, entryBytes } = this.#chunkTable(inode);
      this.source.chargeMapping(count * entryBytes);
    } else if (
      inode.layout === EROFS_LAYOUT.compressedFull ||
      inode.layout === EROFS_LAYOUT.compressedCompact
    ) {
      const { map, index } = await this.#clusterIndex(inode);
      if (!map.wholeFilePacked && inode.size > 0)
        this.source.chargeMapping(index.bytes);
    }
  }

  async read(offset: number, length: number, field: string): Promise<Buffer> {
    this.assertPresent(offset, length, field);
    return this.source.read(offset, length);
  }

  assertPresent(offset: number, length: number, field: string): void {
    const { fileSize } = this.source;
    const { blockCount, blockSize } = this.superblock;
    const filesystemEnd = blockCount * blockSize;
    if (offset + length > filesystemEnd)
      throw erofsMalformed(
        `${field} at bytes ${String(offset)} to ${String(offset + length - 1)} is outside the filesystem, which ends at byte ${String(filesystemEnd)}`,
        offset,
        field,
      );
    if (offset + length > fileSize)
      throw truncatedInput(
        EROFS_FORMAT,
        `EROFS ${field} at bytes ${String(offset)} to ${String(offset + length - 1)} is past the ${String(fileSize)} available image bytes`,
        {
          offset,
          field,
          extent: {
            availableBytes: Math.max(0, fileSize - offset),
            requiredBytes: length,
          },
        },
      );
  }

  async *#flat(inode: ErofsInode): AsyncGenerator<ErofsExtent> {
    const { size, union, bodyEnd } = inode;
    const { blockSize } = this.superblock;
    if (size === 0) return;
    const inline = inode.layout === EROFS_LAYOUT.flatInline;
    const stored = inline
      ? Math.floor((size - 1) / blockSize) * blockSize
      : size;
    if (!inline && union === EROFS_NO_ADDRESS)
      yield { kind: "hole", start: 0, length: size };
    else if (stored > 0)
      yield {
        kind: "stored",
        start: 0,
        length: stored,
        offset: union * blockSize,
      };
    if (inline) {
      this.#assertWithinBlock(inode, bodyEnd, size - stored);
      yield {
        kind: "stored",
        start: stored,
        length: size - stored,
        offset: bodyEnd,
      };
    }
  }

  #chunkTable({ size, union, bodyEnd }: ErofsInode) {
    const chunkBytes =
      2 ** (this.superblock.blockBits + (union & CHUNK_BITS_MASK));
    const indexed = (union & CHUNK_INDEXES) !== 0;
    const entryBytes = indexed ? 8 : 4;
    return {
      chunkBytes,
      indexed,
      entryBytes,
      table: Math.ceil(bodyEnd / entryBytes) * entryBytes,
      count: Math.ceil(size / chunkBytes),
    };
  }

  async #clusterIndex(inode: ErofsInode) {
    const read: typeof this.read = (...range) => this.#mapping(...range);
    const map = await readErofsClusterMap(
      inode,
      this.superblock.blockBits,
      read,
    );
    return { map, index: new ErofsClusterIndex(inode, map, read) };
  }

  async *#chunks(inode: ErofsInode, from: number): AsyncGenerator<ErofsExtent> {
    const { blockSize, extraDevices } = this.superblock;
    const { size, union } = inode;
    if (size === 0) return;
    if ((union & 0xffff & ~KNOWN_CHUNK_BITS) !== 0)
      throw erofsUnsupported(
        `inode ${String(inode.number)} has chunk format 0x${(union & 0xffff).toString(16)}, which this reader does not know`,
        inode.offset + 16,
        "chunk_format",
      );
    const { chunkBytes, indexed, entryBytes, table, count } =
      this.#chunkTable(inode);
    const deviceMask =
      extraDevices === 0 ? 0 : 2 ** Math.ceil(Math.log2(extraDevices + 1)) - 1;
    let pending: ErofsExtent | undefined;
    for (
      let first = Math.floor(from / chunkBytes);
      first < count;
      first += CHUNK_READ_ENTRIES
    ) {
      const entries = Math.min(CHUNK_READ_ENTRIES, count - first);
      const bytes = erofsFields(
        await this.#mapping(
          table + first * entryBytes,
          entries * entryBytes,
          "chunk index",
        ),
      );
      for (let index = 0; index < entries; index += 1) {
        const at = index * entryBytes;
        const block = bytes.u32(at + (indexed ? 4 : 0));
        const device = indexed ? bytes.u16(at + 2) & deviceMask : 0;
        const start = (first + index) * chunkBytes;
        const length = Math.min(chunkBytes, size - start);
        if (device !== 0 && block !== EROFS_NO_ADDRESS)
          throw erofsUnsupported(
            `inode ${String(inode.number)} keeps data on extra device ${String(device)}, which is a separate file`,
            table + (first + index) * entryBytes,
            "device_id",
          );
        const next: ErofsExtent =
          block === EROFS_NO_ADDRESS
            ? { kind: "hole", start, length }
            : { kind: "stored", start, length, offset: block * blockSize };
        const joined = joinedExtent(pending, next);
        if (joined === undefined && pending !== undefined) yield pending;
        pending = joined ?? next;
      }
    }
    if (pending !== undefined) yield pending;
  }

  async *#compressed(
    inode: ErofsInode,
    from: number,
  ): AsyncGenerator<ErofsExtent> {
    const { size } = inode;
    if (size === 0) return;
    const { map, index } = await this.#clusterIndex(inode);
    if (map.wholeFilePacked) {
      yield {
        kind: "packed",
        start: 0,
        length: size,
        offset: map.packedOffset ?? 0,
      };
      return;
    }
    const clusterBytes = 2 ** map.clusterBits;
    const lookBack = Math.ceil(LONGEST_DECODED_BYTES / clusterBytes) + 1;
    const begin = Math.max(0, Math.floor(from / clusterBytes) - lookBack);
    let pending: PendingHead | undefined;
    for await (const clusters of index.from(begin))
      for (const { head, ...tail } of clusters) {
        if (head === undefined) {
          if (pending?.followed === false)
            pending = {
              head: pending.head,
              followed: true,
              storedBlocks:
                "storedBlocks" in tail ? tail.storedBlocks : undefined,
            };
          continue;
        }
        if (pending === undefined) {
          if (begin === 0 && head.start !== 0)
            throw erofsMalformed(
              `inode ${String(inode.number)} does not map its first bytes`,
              inode.offset,
              "clusterofs",
            );
        } else {
          const end = Math.min(head.start, size);
          if (end > from && head.start < size)
            yield* this.#extent(inode, map, pending, end);
          if (head.start >= size) break;
        }
        pending = { head, followed: false, storedBlocks: undefined };
      }
    if (pending === undefined)
      throw erofsMalformed(
        `inode ${String(inode.number)} has no start for its compressed data`,
        inode.offset,
        "di_advise",
      );
    yield* this.#lastExtent(inode, map, pending, index.end);
  }

  *#lastExtent(
    inode: ErofsInode,
    map: ErofsClusterMap,
    pending: PendingHead,
    indexEnd: number,
  ): Generator<ErofsExtent> {
    const { start, block, partial, type } = pending.head;
    const length = inode.size - start;
    if (map.packedOffset !== undefined) {
      const high =
        inode.layout === EROFS_LAYOUT.compressedFull ? (block ?? 0) : 0;
      yield {
        kind: "packed",
        start,
        length,
        offset: map.packedOffset + high * 2 ** 32,
      };
      return;
    }
    if (map.inlineBytes === 0) {
      yield* this.#extent(inode, map, pending, inode.size);
      return;
    }
    this.#assertWithinBlock(inode, indexEnd, map.inlineBytes);
    yield* this.#decodable(inode, map, {
      type,
      start,
      length,
      offset: indexEnd,
      storedBytes: map.inlineBytes,
      partial,
      interlaced: false,
    });
  }

  *#extent(
    inode: ErofsInode,
    map: ErofsClusterMap,
    { head, followed, storedBlocks }: PendingHead,
    end: number,
  ): Generator<ErofsExtent> {
    const { start, block, type, partial } = head;
    const length = end - start;
    const large = map.large[type === EROFS_CLUSTER.first ? 0 : 1];
    const blocks = large && followed ? storedBlocks : 1;
    if (blocks === undefined)
      throw erofsMalformed(
        `inode ${String(inode.number)} does not say how many blocks the data at byte ${String(start)} uses`,
        inode.offset,
        "delta",
      );
    if (block === null || blocks === 0) {
      yield { kind: "hole", start, length };
      return;
    }
    const { blockSize } = this.superblock;
    yield* this.#decodable(inode, map, {
      type,
      start,
      length,
      offset: block * blockSize,
      storedBytes: blocks * blockSize,
      partial,
      interlaced: map.interlaced,
    });
  }

  *#decodable(
    inode: ErofsInode,
    map: ErofsClusterMap,
    data: {
      readonly type: number;
      readonly start: number;
      readonly length: number;
      readonly offset: number;
      readonly storedBytes: number;
      readonly partial: boolean;
      readonly interlaced: boolean;
    },
  ): Generator<ErofsExtent> {
    const { type, start, length, offset, storedBytes, partial } = data;
    if (type === EROFS_CLUSTER.plain) {
      if (length > storedBytes)
        throw erofsMalformed(
          `inode ${String(inode.number)} stores ${String(storedBytes)} plain bytes for ${String(length)} bytes of file data`,
          inode.offset,
          "di_advise",
        );
      const { blockSize } = this.superblock;
      const wrapped = data.interlaced
        ? Math.min(blockSize - (start % blockSize), length)
        : 0;
      if (wrapped > 0)
        yield {
          kind: "stored",
          start,
          length: wrapped,
          offset: offset + storedBytes - blockSize + (start % blockSize),
        };
      if (length > wrapped)
        yield {
          kind: "stored",
          start: start + wrapped,
          length: length - wrapped,
          offset,
        };
      return;
    }
    if (
      storedBytes > LONGEST_COMPRESSED_BYTES ||
      length > LONGEST_DECODED_BYTES
    )
      throw erofsMalformed(
        `inode ${String(inode.number)} declares ${String(storedBytes)} compressed bytes for ${String(length)} bytes, beyond the format's cluster sizes`,
        inode.offset,
        "delta",
      );
    const bit = map.algorithms[type === EROFS_CLUSTER.first ? 0 : 1];
    if ((this.superblock.algorithms.bits & (1 << bit)) === 0)
      throw erofsMalformed(
        `inode ${String(inode.number)} uses compression algorithm ${String(bit)}, which the superblock does not list`,
        inode.offset,
        "h_algorithmtype",
      );
    const algorithm = EROFS_ALGORITHMS[bit];
    if (algorithm === undefined)
      throw erofsUnsupported(
        `inode ${String(inode.number)} uses compression algorithm ${String(bit)}, which this reader does not support`,
        inode.offset,
        "h_algorithmtype",
      );
    yield {
      kind: "compressed",
      start,
      length,
      offset,
      storedBytes,
      algorithm,
      partial,
    };
  }

  #assertWithinBlock(inode: ErofsInode, offset: number, length: number): void {
    const { blockSize } = this.superblock;
    if ((offset % blockSize) + length > blockSize)
      throw erofsMalformed(
        `inode ${String(inode.number)} has inline data that crosses a block boundary`,
        inode.offset,
        "inline_data",
      );
  }

  #mapping(offset: number, length: number, field: string): Promise<Buffer> {
    this.source.chargeMapping(length);
    return this.read(offset, length, field);
  }
}

const joinedExtent = (
  previous: ErofsExtent | undefined,
  next: ErofsExtent,
): ErofsExtent | undefined => {
  if (previous === undefined || previous.kind !== next.kind) return undefined;
  if (
    previous.kind === "stored" &&
    next.kind === "stored" &&
    previous.offset + previous.length !== next.offset
  )
    return undefined;
  return { ...previous, length: previous.length + next.length };
};
