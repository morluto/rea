import {
  DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS,
  type FilesystemImageReaderLimits,
} from "../domain/artifactReaderLimits.js";
import type {
  FilesystemImageRecord,
  FilesystemImageSource,
} from "../domain/filesystemImage.js";
import {
  EROFS_FORMAT,
  erofsDirectoryRecords,
  erofsMalformed,
  readErofsSuperblock,
  type ErofsInode,
  type ErofsSuperblock,
} from "../domain/firmware/erofsImage.js";
import {
  ErofsVolume,
  type ErofsExtent,
} from "../domain/firmware/erofsVolume.js";
import type {
  ErofsEntryMetadata,
  ErofsMetadata,
} from "../domain/formatMetadata/firmwareMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactSegmentChunks } from "./ArtifactSegmentStream.js";
import {
  decodeErofsExtent,
  erofsDecoderRefusal,
  type ErofsCompressedExtent,
} from "./ErofsExtentDecoder.js";
import {
  FilesystemImageArtifactReader,
  type FilesystemEntryFacts,
  type FilesystemFileContent,
  type FilesystemImageCounts,
  type FilesystemImageVolume,
} from "./FilesystemImageArtifactReader.js";

const LONGEST_LINK_TARGET_BYTES = 4096;

interface DecodedPackedExtent {
  readonly start: number;
  readonly bytes: Buffer;
}

interface PackedExtentCache {
  latest: DecodedPackedExtent | undefined;
}

export class ErofsArtifactReader extends FilesystemImageArtifactReader<
  ErofsInode,
  ErofsImageVolume,
  ErofsMetadata
> {
  #superblock: ErofsSuperblock | undefined;
  readonly #packed: PackedExtentCache = { latest: undefined };

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    limits: FilesystemImageReaderLimits = DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS,
    expandedBytes?: number,
  ) {
    super(path, { format: EROFS_FORMAT, limits, expandedBytes }, admitted);
  }

  protected override async openVolume(
    source: FilesystemImageSource,
    signal: AbortSignal | undefined,
  ): Promise<ErofsImageVolume> {
    this.#superblock ??= await readErofsSuperblock(
      source.fileSize,
      source.read,
    );
    return new ErofsImageVolume(this.#superblock, source, this.#packed, signal);
  }

  protected override describeEntry(
    facts: FilesystemEntryFacts,
  ): ErofsEntryMetadata {
    return { kind: "erofs-entry", ...facts };
  }

  protected override describeVolume(
    { superblock }: ErofsImageVolume,
    counts: FilesystemImageCounts,
  ): ErofsMetadata {
    return {
      kind: "erofs",
      uuid: superblock.uuid,
      volume_name: superblock.volumeName,
      block_size: superblock.blockSize,
      block_count: superblock.blockCount,
      inode_count: superblock.inodeCount,
      features: [...superblock.features],
      compression: [
        ...superblock.algorithms.known,
        ...superblock.algorithms.unknown,
      ],
      ...counts,
    };
  }

  protected override volumeLimitations(
    { superblock }: ErofsImageVolume,
    fileSize: number,
  ): string[] {
    const limitations: string[] = [];
    const { algorithms, reservedBytes } = superblock;
    if (algorithms.unknown.length > 0)
      limitations.push(
        `The EROFS superblock declares unrecognized compression algorithms (${algorithms.unknown.join(", ")}).`,
      );
    if (reservedBytes !== null)
      limitations.push(
        `EROFS superblock reserved fields contain ${String(reservedBytes.count)} nonzero byte(s), the first at offset 0x${reservedBytes.firstOffset.toString(16)}. These bytes were not interpreted.`,
      );
    const declared = superblock.blockCount * superblock.blockSize;
    if (fileSize < declared)
      limitations.push(
        `The EROFS superblock declares ${String(declared)} bytes but only ${String(fileSize)} are present.`,
      );
    else if (fileSize > declared)
      limitations.push(
        `${String(fileSize - declared)} byte(s) after the EROFS filesystem, starting at offset ${String(declared)}, were not examined. Android images keep dm-verity hashes and an AVB footer there.`,
      );
    return limitations;
  }
}

class ErofsImageVolume implements FilesystemImageVolume<ErofsInode> {
  readonly #volume: ErofsVolume;
  #packedIndexCharged = false;

  constructor(
    readonly superblock: ErofsSuperblock,
    private readonly source: FilesystemImageSource,
    private readonly packed: PackedExtentCache,
    private readonly signal: AbortSignal | undefined,
  ) {
    this.#volume = new ErofsVolume(superblock, source);
  }

  root(): Promise<ErofsInode> {
    return this.node(this.superblock.rootInode);
  }

  node(number: number): Promise<ErofsInode> {
    return this.#volume.inode(number);
  }

  async *records(directory: ErofsInode): AsyncGenerator<FilesystemImageRecord> {
    const { blockSize } = this.superblock;
    let held: Buffer = Buffer.alloc(0);
    for await (const chunk of this.chunks(directory)) {
      held = held.length === 0 ? chunk : Buffer.concat([held, chunk]);
      let at = 0;
      for (; held.length - at >= blockSize; at += blockSize)
        yield* erofsDirectoryRecords(
          held.subarray(at, at + blockSize),
          directory,
        );
      held = held.subarray(at);
    }
    if (held.length > 0) yield* erofsDirectoryRecords(held, directory);
  }

  async content(file: ErofsInode): Promise<FilesystemFileContent> {
    let firstStored: FilesystemFileContent["firstStored"];
    let extents = 0;
    let holes = 0;
    let decoded = 0;
    for await (const extent of this.#volume.extents(file)) {
      extents += 1;
      if (extent.kind === "hole") holes += 1;
      else if (extent.kind === "stored") {
        const { offset, length } = extent;
        this.#volume.assertPresent(offset, length, "file data");
        firstStored ??= { offset, length };
      } else if (extent.kind === "compressed") {
        const { offset, storedBytes, algorithm } = extent;
        this.#volume.assertPresent(offset, storedBytes, "compressed data");
        const refusal = erofsDecoderRefusal(algorithm, offset);
        if (refusal !== undefined) throw refusal;
        decoded += 1;
      } else {
        const packed = await this.#packedInode(
          file,
          extent.offset,
          extent.length,
        );
        if (!this.#packedIndexCharged) await this.#volume.chargeIndex(packed);
        this.#packedIndexCharged = true;
        decoded += 1;
      }
    }
    if (decoded > 0) return { layout: "compressed", firstStored: undefined };
    return {
      firstStored,
      layout:
        extents === 0
          ? "empty"
          : holes > 0
            ? "sparse"
            : extents === 1
              ? "contiguous"
              : "fragmented",
    };
  }

  async target(link: ErofsInode): Promise<Buffer> {
    if (link.size > LONGEST_LINK_TARGET_BYTES)
      throw erofsMalformed(
        `symbolic link inode ${String(link.number)} declares a ${String(link.size)}-byte target`,
        link.offset + 8,
        "i_size",
      );
    const parts: Buffer[] = [];
    for await (const chunk of this.chunks(link)) parts.push(chunk);
    return Buffer.concat(parts);
  }

  async *chunks(file: ErofsInode): AsyncGenerator<Buffer> {
    for await (const extent of this.#volume.extents(file))
      if (extent.kind === "packed")
        yield* this.#packedChunks(file, extent.offset, extent.length);
      else yield* this.#extentChunks(extent);
  }

  async *#extentChunks(
    extent: Exclude<ErofsExtent, { readonly kind: "packed" }>,
  ): AsyncGenerator<Buffer> {
    if (extent.kind === "compressed") yield await this.#decode(extent);
    else
      yield* artifactSegmentChunks(
        [
          {
            offset: extent.kind === "hole" ? null : extent.offset,
            length: extent.length,
          },
        ],
        (offset, length) => this.#volume.read(offset, length, "file data"),
      );
  }

  async #decode(extent: ErofsCompressedExtent): Promise<Buffer> {
    const { blockSize, features } = this.superblock;
    return decodeErofsExtent(
      extent,
      await this.#volume.read(
        extent.offset,
        extent.storedBytes,
        "compressed data",
      ),
      { blockSize, zeroPadded: features.has("lz4_0padding") },
      this.signal,
    );
  }

  async #packedInode(
    file: ErofsInode,
    offset: number,
    length: number,
  ): Promise<ErofsInode> {
    const { packedInode } = this.superblock;
    if (packedInode === 0 || file.number === packedInode)
      throw erofsMalformed(
        `inode ${String(file.number)} refers to packed data that the image does not have`,
        file.offset,
        "h_fragmentoff",
      );
    const packed = await this.node(packedInode);
    const end = offset + length;
    if (end > packed.size)
      throw erofsMalformed(
        `inode ${String(file.number)} refers to packed bytes ${String(offset)} to ${String(end - 1)} of ${String(packed.size)}`,
        file.offset,
        "h_fragmentoff",
      );
    return packed;
  }

  async *#packedChunks(
    file: ErofsInode,
    offset: number,
    length: number,
  ): AsyncGenerator<Buffer> {
    const packed = await this.#packedInode(file, offset, length);
    const end = offset + length;
    let position = offset;
    const latest = this.packed.latest;
    if (latest !== undefined && position >= latest.start) {
      const held = latest.bytes.subarray(
        position - latest.start,
        end - latest.start,
      );
      position += held.length;
      if (held.length > 0) yield held;
    }
    if (position >= end) return;
    for await (const extent of this.#volume.extents(packed, position)) {
      if (position >= end) return;
      if (extent.kind === "packed")
        throw erofsMalformed(
          "the packed inode refers to itself",
          packed.offset,
          "h_fragmentoff",
        );
      const { start } = extent;
      if (start + extent.length <= position) continue;
      if (start > position) break;
      if (extent.kind === "compressed") {
        const bytes = await this.#decode(extent);
        this.packed.latest = { start, bytes };
        const wanted = bytes.subarray(position - start, end - start);
        position += wanted.length;
        yield wanted;
        continue;
      }
      const skipped = position - start;
      const wanted = Math.min(extent.length - skipped, end - position);
      position += wanted;
      yield* this.#extentChunks(
        extent.kind === "hole"
          ? { kind: "hole", start, length: wanted }
          : {
              kind: "stored",
              start,
              length: wanted,
              offset: extent.offset + skipped,
            },
      );
    }
    if (position < end)
      throw erofsMalformed(
        `inode ${String(file.number)} refers to packed bytes that are not mapped`,
        packed.offset,
        "h_fragmentoff",
      );
  }
}
