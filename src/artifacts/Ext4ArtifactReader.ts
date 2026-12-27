import {
  DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS,
  type FilesystemImageReaderLimits,
} from "../domain/artifactReaderLimits.js";
import type {
  FilesystemImageRecord,
  FilesystemImageSource,
} from "../domain/filesystemImage.js";
import {
  EXT4_FORMAT,
  EXT4_ROOT_INODE,
  ext4DirectoryEntries,
  ext4Malformed,
  readExt4Superblock,
  type Ext4Inode,
  type Ext4Superblock,
} from "../domain/firmware/ext4Image.js";
import { Ext4Volume } from "../domain/firmware/ext4Volume.js";
import type {
  Ext4EntryMetadata,
  Ext4Metadata,
} from "../domain/formatMetadata/firmwareMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactSegmentChunks } from "./ArtifactSegmentStream.js";
import {
  FilesystemImageArtifactReader,
  type FilesystemEntryFacts,
  type FilesystemFileContent,
  type FilesystemImageCounts,
  type FilesystemImageVolume,
} from "./FilesystemImageArtifactReader.js";

export class Ext4ArtifactReader extends FilesystemImageArtifactReader<
  Ext4Inode,
  Ext4ImageVolume,
  Ext4Metadata
> {
  #superblock: Ext4Superblock | undefined;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    limits: FilesystemImageReaderLimits = DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS,
    expandedBytes?: number,
  ) {
    super(path, { format: EXT4_FORMAT, limits, expandedBytes }, admitted);
  }

  protected override async openVolume(
    source: FilesystemImageSource,
  ): Promise<Ext4ImageVolume> {
    this.#superblock ??= await readExt4Superblock(source.fileSize, source.read);
    return new Ext4ImageVolume(this.#superblock, source);
  }

  protected override describeEntry(
    facts: FilesystemEntryFacts,
  ): Ext4EntryMetadata {
    return { kind: "ext4-entry", ...facts };
  }

  protected override describeVolume(
    { superblock }: Ext4ImageVolume,
    counts: FilesystemImageCounts,
  ): Ext4Metadata {
    return {
      kind: "ext4",
      uuid: superblock.uuid,
      volume_name: superblock.volumeName,
      last_mounted: superblock.lastMounted,
      block_size: superblock.blockSize,
      block_count: superblock.blockCount,
      inode_count: superblock.inodeCount,
      features: [...superblock.features],
      ...counts,
    };
  }

  protected override volumeLimitations(
    { superblock }: Ext4ImageVolume,
    fileSize: number,
  ): string[] {
    return volumeLimitations(superblock, fileSize);
  }
}

class Ext4ImageVolume implements FilesystemImageVolume<Ext4Inode> {
  readonly #volume: Ext4Volume;

  constructor(
    readonly superblock: Ext4Superblock,
    private readonly source: FilesystemImageSource,
  ) {
    this.#volume = new Ext4Volume(superblock, source);
  }

  root(): Promise<Ext4Inode> {
    return this.node(EXT4_ROOT_INODE);
  }

  node(number: number): Promise<Ext4Inode> {
    return this.#volume.inode(number);
  }

  chunks(file: Ext4Inode): AsyncIterable<Buffer> {
    return artifactSegmentChunks(this.#volume.segments(file), this.source.read);
  }

  async *records(directory: Ext4Inode): AsyncGenerator<FilesystemImageRecord> {
    const { blockSize, features } = this.superblock;
    let position = 0;
    let missing = 0;
    for await (const { offset, length } of this.#volume.segments(directory)) {
      if (offset === null) missing += length;
      else
        for (let at = 0; at < length; at += blockSize) {
          const block = await this.#volume.read(
            offset + at,
            Math.min(blockSize, length - at),
            "directory block",
          );
          yield* ext4DirectoryEntries(block, offset + at, features);
        }
      position += length;
    }
    if (position % blockSize !== 0)
      throw ext4Malformed(
        `directory inode ${String(directory.number)} has size ${String(directory.size)}, which is not a whole number of blocks`,
        directory.offset + 4,
        "i_size",
      );
    if (missing > 0)
      throw ext4Malformed(
        `directory inode ${String(directory.number)} has no blocks for ${String(missing)} of its ${String(directory.size)} bytes`,
        directory.offset + 0x28,
        "i_block",
      );
  }

  async content(inode: Ext4Inode): Promise<FilesystemFileContent> {
    let firstStored: FilesystemFileContent["firstStored"];
    let segments = 0;
    let holes = 0;
    for await (const segment of this.#volume.segments(inode)) {
      const { offset, length } = segment;
      segments += 1;
      if (offset === null) {
        holes += 1;
        continue;
      }
      if (offset + length > this.source.fileSize)
        throw ext4Malformed(
          `file data at byte ${String(offset)} is past the ${String(this.source.fileSize)} available image bytes`,
          offset,
          "i_block",
        );
      firstStored ??= { offset, length };
    }
    return {
      firstStored,
      layout:
        segments === 0
          ? "empty"
          : holes > 0
            ? "sparse"
            : segments === 1
              ? "contiguous"
              : "fragmented",
    };
  }

  async target(inode: Ext4Inode): Promise<Buffer> {
    if (inode.storesTargetInline) return inode.map.subarray(0, inode.size);
    if (inode.size > this.superblock.blockSize)
      throw ext4Malformed(
        `symbolic link inode ${String(inode.number)} declares a ${String(inode.size)}-byte target`,
        inode.offset + 4,
        "i_size",
      );
    const parts: Buffer[] = [];
    for await (const { offset, length } of this.#volume.segments(inode))
      parts.push(
        offset === null
          ? Buffer.alloc(length)
          : await this.#volume.read(offset, length, "symbolic link target"),
      );
    return Buffer.concat(parts);
  }
}

const volumeLimitations = (
  { filesystemBytes: declared, features, state, reservedBytes }: Ext4Superblock,
  fileSize: number,
): string[] => {
  return [
    ...(reservedBytes === null
      ? []
      : [
          `ext4 superblock reserved fields contain ${String(reservedBytes.count)} nonzero byte(s), the first at offset 0x${reservedBytes.firstOffset.toString(16)}. These bytes were not interpreted.`,
        ]),
    ...(fileSize < declared
      ? [
          `The ext4 superblock declares ${String(declared)} bytes but only ${String(fileSize)} are present.`,
        ]
      : []),
    ...(fileSize > declared
      ? [
          `${String(fileSize - declared)} byte(s) after the ext4 filesystem, starting at offset ${String(declared)}, were not examined. Android images keep dm-verity hashes and an AVB footer there.`,
        ]
      : []),
    ...(features.has("needs_recovery")
      ? [
          "The ext4 journal holds changes that were not applied; files can differ from what a mounted copy shows.",
        ]
      : []),
    ...((state & 2) !== 0
      ? ["The ext4 superblock records that the filesystem had errors."]
      : []),
  ];
};
