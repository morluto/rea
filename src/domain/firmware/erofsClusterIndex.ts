import {
  EROFS_LAYOUT,
  erofsFields,
  erofsMalformed,
  erofsUnsupported,
  type ErofsInode,
} from "./erofsImage.js";

const HEADER_BYTES = 8;
const FULL_INDEX_GAP = 8;
const FULL_RECORD_BYTES = 8;
const COMPACT_PACK = { wide: 8, narrow: 32 } as const;
const COMPACT_ENTRIES = { wide: 2, narrow: 16 } as const;
const COMPACT_ALIGNMENT = 32;
const LARGEST_COMPACT_CLUSTER_BITS = 14;
const LARGEST_NARROW_CLUSTER_BITS = 12;
const STORED_COUNT_FLAG = 1 << 11;
const PARTIAL_FLAG = 1 << 15;
const HOLE_FLAG = 1 << 14;
const NON_HEAD = 2;
const READ_BYTES = 64 * 1024;

const ADVICE = {
  narrowPacks: 0x01,
  extents: 0x01,
  largeFirst: 0x02,
  largeSecond: 0x04,
  inlineTail: 0x08,
  interlaced: 0x10,
  fragmentTail: 0x20,
} as const;

export const EROFS_CLUSTER = { plain: 0, first: 1, second: 3 } as const;

export interface ErofsClusterHead {
  readonly type: number;
  readonly start: number;
  readonly block: number | null;
  readonly partial: boolean;
}

export type ErofsCluster =
  | { readonly head: ErofsClusterHead }
  | { readonly head: undefined; readonly storedBlocks: number | undefined };

export interface ErofsClusterMap {
  readonly clusterBits: number;
  readonly algorithms: readonly [number, number];
  readonly large: readonly [boolean, boolean];
  readonly interlaced: boolean;
  readonly packedOffset: number | undefined;
  readonly inlineBytes: number;
  readonly wholeFilePacked: boolean;
  readonly narrowPacks: boolean;
  readonly headerEnd: number;
}

export type ErofsMetadataRead = (
  offset: number,
  length: number,
  field: string,
) => Promise<Buffer>;

export const readErofsClusterMap = async (
  inode: ErofsInode,
  blockBits: number,
  read: ErofsMetadataRead,
): Promise<ErofsClusterMap> => {
  const offset = Math.ceil(inode.bodyEnd / HEADER_BYTES) * HEADER_BYTES;
  const header = erofsFields(
    await read(offset, HEADER_BYTES, "compression header"),
  );
  const advice = header.u16(4);
  const algorithms = header.u8(6);
  const clusterFlags = header.u8(7);
  const wholeFilePacked = (clusterFlags & 0x80) !== 0;
  if (
    !wholeFilePacked &&
    inode.layout === EROFS_LAYOUT.compressedFull &&
    (advice & ADVICE.extents) !== 0
  )
    throw erofsUnsupported(
      `inode ${String(inode.number)} lists its compressed data as extent records, which this reader does not decode`,
      offset + 4,
      "h_advise",
    );
  const reservedClusterFlags = wholeFilePacked ? 0 : clusterFlags & 0x70;
  if (reservedClusterFlags !== 0)
    throw erofsMalformed(
      `inode ${String(inode.number)} compression header sets reserved cluster flags 0x${reservedClusterFlags.toString(16)}`,
      offset + 7,
      "h_clusterbits",
    );
  const fragmentTail = (advice & ADVICE.fragmentTail) !== 0;
  const clusterBits = blockBits + (clusterFlags & 0x0f);
  if (
    inode.layout === EROFS_LAYOUT.compressedCompact &&
    !wholeFilePacked &&
    (clusterBits !== blockBits || clusterBits > LARGEST_COMPACT_CLUSTER_BITS)
  )
    throw erofsUnsupported(
      `inode ${String(inode.number)} uses a compact index with ${String(2 ** clusterBits)}-byte clusters in ${String(2 ** blockBits)}-byte blocks`,
      offset + 7,
      "h_clusterbits",
    );
  return {
    clusterBits,
    algorithms: [algorithms & 0x0f, algorithms >>> 4],
    large: [
      (advice & ADVICE.largeFirst) !== 0,
      (advice & ADVICE.largeSecond) !== 0,
    ],
    interlaced: (advice & ADVICE.interlaced) !== 0,
    wholeFilePacked,
    packedOffset: wholeFilePacked
      ? header.u32(0) + (header.u32(4) & 0x7fff_ffff) * 2 ** 32
      : fragmentTail
        ? header.u32(0)
        : undefined,
    inlineBytes:
      !wholeFilePacked && !fragmentTail && (advice & ADVICE.inlineTail) !== 0
        ? header.u16(2)
        : 0,
    narrowPacks: (advice & ADVICE.narrowPacks) !== 0,
    headerEnd: offset + HEADER_BYTES,
  };
};

interface IndexRegion {
  readonly offset: number;
  readonly first: number;
  readonly count: number;
  readonly packBytes: number;
  readonly packEntries: number;
}

export class ErofsClusterIndex {
  readonly #regions: readonly IndexRegion[];
  readonly #clusterBytes: number;
  readonly count: number;

  constructor(
    private readonly inode: ErofsInode,
    private readonly map: ErofsClusterMap,
    private readonly read: ErofsMetadataRead,
  ) {
    this.#clusterBytes = 2 ** map.clusterBits;
    this.count = Math.ceil(inode.size / this.#clusterBytes);
    this.#regions =
      inode.layout === EROFS_LAYOUT.compressedFull
        ? [
            {
              offset: map.headerEnd + FULL_INDEX_GAP,
              first: 0,
              count: this.count,
              packBytes: FULL_RECORD_BYTES,
              packEntries: 1,
            },
          ]
        : this.#compactRegions();
  }

  get bytes(): number {
    return this.end - this.#regions[0]!.offset;
  }

  get end(): number {
    const { offset, count, packBytes, packEntries } = this.#regions.at(-1)!;
    return offset + Math.ceil(count / packEntries) * packBytes;
  }

  async *from(cluster: number): AsyncGenerator<readonly ErofsCluster[]> {
    for (const region of this.#regions) {
      const { offset, first, count, packBytes, packEntries } = region;
      const packs = Math.ceil(count / packEntries);
      const perRead = Math.floor(READ_BYTES / packBytes);
      let pack = Math.max(0, Math.floor((cluster - first) / packEntries));
      while (pack < packs) {
        const wanted = Math.min(perRead, packs - pack);
        const bytes = await this.read(
          offset + pack * packBytes,
          wanted * packBytes,
          "compression index",
        );
        const clusters: ErofsCluster[] = [];
        for (let index = 0; index < wanted; index += 1) {
          const start = (pack + index) * packEntries;
          const stored = bytes.subarray(
            index * packBytes,
            (index + 1) * packBytes,
          );
          const entries = Math.min(packEntries, count - start);
          if (packEntries === 1)
            clusters.push(this.#fullRecord(stored, first + start));
          else this.#compactPack(clusters, stored, first + start, entries);
        }
        yield clusters;
        pack += wanted;
      }
    }
  }

  #compactRegions(): readonly IndexRegion[] {
    const { headerEnd, narrowPacks, clusterBits } = this.map;
    const aligned = Math.ceil(headerEnd / COMPACT_ALIGNMENT);
    const lead = Math.min(
      this.count,
      (aligned * COMPACT_ALIGNMENT - headerEnd) / 4,
    );
    const narrow =
      narrowPacks &&
      clusterBits <= LARGEST_NARROW_CLUSTER_BITS &&
      lead < this.count
        ? Math.floor((this.count - lead) / COMPACT_ENTRIES.narrow) *
          COMPACT_ENTRIES.narrow
        : 0;
    const wide = { packBytes: COMPACT_PACK.wide, packEntries: 2 };
    const narrowEnd = headerEnd + lead * 4 + narrow * 2;
    return [
      { offset: headerEnd, first: 0, count: lead, ...wide },
      {
        offset: headerEnd + lead * 4,
        first: lead,
        count: narrow,
        packBytes: COMPACT_PACK.narrow,
        packEntries: COMPACT_ENTRIES.narrow,
      },
      {
        offset: narrowEnd,
        first: lead + narrow,
        count: this.count - lead - narrow,
        ...wide,
      },
    ].filter(({ count }) => count > 0);
  }

  #head(
    cluster: number,
    type: number,
    within: number,
    block: number | null,
    partial: boolean,
  ): ErofsCluster {
    if (within >= this.#clusterBytes)
      throw erofsMalformed(
        `inode ${String(this.inode.number)} starts compressed data at byte ${String(within)} of a ${String(this.#clusterBytes)}-byte cluster`,
        this.inode.offset,
        "clusterofs",
      );
    return {
      head: {
        type,
        start: cluster * this.#clusterBytes + within,
        block,
        partial,
      },
    };
  }

  #fullRecord(stored: Buffer, cluster: number): ErofsCluster {
    const record = erofsFields(stored);
    const advice = record.u16(0);
    const type = advice & 3;
    if (type === NON_HEAD) {
      const distance = record.u16(4);
      return {
        head: undefined,
        storedBlocks:
          (distance & STORED_COUNT_FLAG) === 0
            ? undefined
            : distance & ~STORED_COUNT_FLAG,
      };
    }
    return this.#head(
      cluster,
      type,
      record.u16(2),
      (advice & HOLE_FLAG) === 0 ? record.u32(4) : null,
      (advice & PARTIAL_FLAG) !== 0,
    );
  }

  #compactPack(
    clusters: ErofsCluster[],
    stored: Buffer,
    first: number,
    entries: number,
  ): void {
    const { clusterBits, large } = this.map;
    const pack = erofsFields(stored);
    const capacity =
      stored.length === COMPACT_PACK.narrow
        ? COMPACT_ENTRIES.narrow
        : COMPACT_ENTRIES.wide;
    const entryBits = ((stored.length - 4) * 8) / capacity;
    const valueBits = Math.max(clusterBits, 12);
    let next = pack.u32(stored.length - 4) + (large[0] ? 0 : 1);
    for (let index = 0; index < entries; index += 1) {
      const bit = index * entryBits;
      const word = pack.u32(bit >>> 3) >>> (bit & 7);
      const value = word & (2 ** valueBits - 1);
      const type = (word >>> valueBits) & 3;
      if (type !== NON_HEAD) {
        clusters.push(this.#head(first + index, type, value, next, false));
        next += 1;
        continue;
      }
      const counted = large[0] && (value & STORED_COUNT_FLAG) !== 0;
      const storedBlocks = counted ? value & ~STORED_COUNT_FLAG : undefined;
      if (storedBlocks !== undefined)
        next += storedBlocks - (index > 0 ? 1 : 0);
      clusters.push({ head: undefined, storedBlocks });
    }
  }
}
