import type { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import {
  DEFAULT_EXT4_READER_LIMITS,
  type Ext4ReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { Budget } from "../domain/budget.js";
import {
  EXT4_FORMAT,
  EXT4_ROOT_INODE,
  ext4DirectoryEntries,
  ext4Malformed,
  readExt4Superblock,
  type Ext4DirectoryEntry,
  type Ext4Inode,
  type Ext4Superblock,
} from "../domain/firmware/ext4Image.js";
import { Ext4Volume, type Ext4Segment } from "../domain/firmware/ext4Volume.js";
import type {
  Ext4EntryMetadata,
  Ext4Metadata,
} from "../domain/formatMetadata/firmwareMetadata.js";
import { imagePathSegment } from "../domain/imagePathSegment.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "../domain/strictUtf8.js";
import { observedSymlinkTarget } from "../domain/symlinkTarget.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactEntryContentUnavailable,
  artifactParseFailure,
  artifactReaderLimitFailure,
  type ArtifactEntry,
  type ArtifactReaderFailure,
  type ArtifactTraversalOmission,
} from "../resources/index.js";
import { StoredArtifactExpansion } from "./artifactExpansionAdmission.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import { artifactSegmentSource } from "./ArtifactSegmentStream.js";
import type { ArtifactMemberLifecycle } from "./OwnedArtifactStream.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

type Ext4Entry = ArtifactEntry & {
  readonly formatMetadata: Ext4EntryMetadata;
};

interface PendingDirectory {
  readonly inode: Ext4Inode;
  readonly path: string;
  readonly sourcePath: string;
}

interface FileLayout {
  readonly firstStored: Ext4Segment | undefined;
  readonly segments: number;
  readonly holes: number;
}

interface NamedNode {
  readonly inode: Ext4Inode;
  readonly name: Buffer;
  readonly path: string;
  readonly sourcePath: string;
  readonly renamed: boolean;
}

class RepeatedProblem {
  #count = 0;
  #first = "";

  constructor(private readonly subject: string) {}

  add(detail: string): void {
    if (this.#count === 0) this.#first = detail;
    this.#count += 1;
  }

  report(): string[] {
    return this.#count === 0
      ? []
      : [`${String(this.#count)} ${this.subject}; the first: ${this.#first}`];
  }
}

const limitCharge = (
  field: keyof Ext4ReaderLimits,
  limits: Ext4ReaderLimits,
  unit: "bytes" | "count",
): ((amount: number) => void) => {
  const budget = new Budget(limits[field]);
  return (amount) =>
    budget.charge(amount, () =>
      artifactReaderLimitFailure(
        `artifact_limits.ext4.${field}`,
        limits[field],
        unit,
        { lowerBound: BigInt(budget.used) + BigInt(amount) },
        "capacity",
      ),
    );
};

const readFailure = (cause: unknown): unknown =>
  cause instanceof ParseFailureError
    ? artifactParseFailure(cause, undefined, () => "capacity")
    : cause;

const problemDetail = (cause: unknown): string => {
  if (cause instanceof ParseFailureError) return cause.message;
  throw cause;
};

export class Ext4ArtifactReader extends PositionalArtifactReader<
  Ext4Metadata,
  Ext4Entry
> {
  override readonly format = EXT4_FORMAT;
  #superblock: Ext4Superblock | undefined;
  readonly #assembled = new Map<string, Ext4Inode>();
  readonly #unavailable = new Map<string, string>();

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly limits: Ext4ReaderLimits = DEFAULT_EXT4_READER_LIMITS,
    private readonly expandedBytes?: number,
  ) {
    super(path, "ext4 image", admitted);
  }

  protected override contentRefusal(
    entry: Ext4Entry,
  ): ArtifactReaderFailure | undefined {
    const reason = this.#unavailable.get(entry.adapterKey);
    return reason === undefined
      ? super.contentRefusal(entry)
      : new ArtifactEntryContentUnavailable(
          `ext4 file ${entry.path} cannot be read: ${reason}`,
          reason,
        );
  }

  protected override entrySource(
    entry: Ext4Entry,
    carrier: StableRegularFileDescriptor,
    member: ArtifactMemberLifecycle,
  ): Readable | undefined {
    const inode = this.#assembled.get(entry.adapterKey);
    const superblock = this.#superblock;
    if (inode === undefined || superblock === undefined) return undefined;
    const volume = new Ext4Volume(superblock, {
      fileSize: carrier.initial.size,
      read: createExactArtifactRead(
        EXT4_FORMAT,
        carrier.handle,
        carrier.initial.size,
        member.signal,
      ),
      chargeMapping: () => undefined,
    });
    return artifactSegmentSource(
      EXT4_FORMAT,
      volume.segments(inode),
      carrier,
      member,
    );
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<Ext4Metadata, Ext4Entry>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    const read = createExactArtifactRead(EXT4_FORMAT, handle, fileSize, signal);
    this.#assembled.clear();
    this.#unavailable.clear();
    try {
      const superblock = await readExt4Superblock(fileSize, read);
      this.#superblock = superblock;
      const volume = new Ext4Volume(superblock, {
        fileSize,
        read,
        chargeMapping: limitCharge("mapping_bytes", this.limits, "bytes"),
      });
      const tree = new Ext4Tree(volume, fileSize, this.limits, {
        assembled: this.#assembled,
        unavailable: this.#unavailable,
      });
      await tree.walk(async (steps) => {
        if (steps % 256 === 0) await setImmediate();
        this.assertOpen(signal);
      });
      tree.expansion.admit(fileSize, this.expandedBytes);
      const limitations = [
        ...volumeLimitations(superblock, fileSize),
        ...tree.limitations(),
      ];
      return {
        entries: tree.entries,
        omissions: tree.omissions,
        coverage: {
          status: limitations.length === 0 ? "complete" : "unknown",
          limitations,
        },
        formatMetadata: toMetadata(superblock, tree),
      };
    } catch (cause: unknown) {
      throw readFailure(cause);
    }
  }
}

class Ext4Tree {
  readonly entries: Ext4Entry[] = [];
  readonly omissions: ArtifactTraversalOmission[] = [];
  readonly expansion = new StoredArtifactExpansion();
  directoryCount = 0;
  fileCount = 0;
  symlinkCount = 0;
  readonly #directories = new Set<number>([EXT4_ROOT_INODE]);
  readonly #nodes = new RepeatedProblem(
    "ext4 directory record(s) could not be followed and are not listed",
  );
  readonly #listings = new RepeatedProblem(
    "ext4 directory listing(s) are incomplete",
  );
  readonly #contents = new RepeatedProblem(
    "ext4 file(s) are listed without readable content",
  );
  readonly #targets = new RepeatedProblem(
    "ext4 symbolic link target(s) could not be read",
  );
  readonly #chargeEntries: (amount: number) => void;
  readonly #chargeDirectories: (amount: number) => void;
  readonly #chargePaths: (amount: number) => void;

  constructor(
    private readonly volume: Ext4Volume,
    private readonly fileSize: number,
    limits: Ext4ReaderLimits,
    private readonly content: {
      readonly assembled: Map<string, Ext4Inode>;
      readonly unavailable: Map<string, string>;
    },
  ) {
    this.#chargeEntries = limitCharge("entry_count", limits, "count");
    this.#chargeDirectories = limitCharge("directory_bytes", limits, "bytes");
    this.#chargePaths = limitCharge("path_bytes", limits, "bytes");
  }

  limitations(): string[] {
    return [
      ...this.#listings.report(),
      ...this.#nodes.report(),
      ...this.#contents.report(),
      ...this.#targets.report(),
    ];
  }

  async walk(checkpoint: (steps: number) => Promise<void>): Promise<void> {
    const root = await this.volume.inode(EXT4_ROOT_INODE);
    if (root.type !== "directory")
      throw ext4Malformed(
        "the root inode is not a directory",
        root.offset,
        "i_mode",
      );
    const stack: PendingDirectory[] = [
      { inode: root, path: "", sourcePath: "" },
    ];
    let steps = 0;
    while (stack.length > 0) {
      const directory = stack.pop()!;
      const used = new Set<string>();
      const children: PendingDirectory[] = [];
      try {
        for await (const record of this.#records(directory.inode)) {
          await checkpoint(++steps);
          const child = await this.#add(record, directory, used);
          if (child !== undefined) children.push(child);
        }
      } catch (cause: unknown) {
        this.#listings.add(`${directory.path || "/"}: ${problemDetail(cause)}`);
      }
      while (children.length > 0) stack.push(children.pop()!);
    }
  }

  async *#records(directory: Ext4Inode): AsyncGenerator<Ext4DirectoryEntry> {
    const { blockSize, features } = this.volume.superblock;
    this.#chargeDirectories(directory.size);
    let position = 0;
    let missing = 0;
    for await (const { offset, length } of this.volume.segments(directory)) {
      if (offset === null) missing += length;
      else
        for (let at = 0; at < length; at += blockSize) {
          const block = await this.volume.read(
            offset + at,
            blockSize,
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

  async #add(
    record: Ext4DirectoryEntry,
    directory: PendingDirectory,
    used: Set<string>,
  ): Promise<PendingDirectory | undefined> {
    const text = decodeUtf8PreservingBomOrNull(record.name);
    if (text === "." || text === "..") return undefined;
    this.#chargeEntries(1);
    const { segment, renamed } = imagePathSegment(
      text ?? "",
      this.entries.length + this.omissions.length,
      used,
      directory.path === "",
    );
    const path =
      directory.path === "" ? segment : `${directory.path}/${segment}`;
    const sourceName = text ?? segment;
    const sourcePath =
      directory.sourcePath === ""
        ? sourceName
        : `${directory.sourcePath}/${sourceName}`;
    this.#chargePaths(Buffer.byteLength(path) + Buffer.byteLength(sourcePath));
    let inode: Ext4Inode;
    try {
      inode = await this.volume.inode(record.inode);
    } catch (cause: unknown) {
      this.#nodes.add(`${path}: ${problemDetail(cause)}`);
      return undefined;
    }
    const node: NamedNode = {
      inode,
      name: Buffer.from(record.name),
      path,
      sourcePath,
      renamed,
    };
    if (inode.type === "file") {
      await this.#file(node);
      return undefined;
    }
    if (inode.type === "symlink") {
      await this.#symlink(node);
      return undefined;
    }
    if (inode.type !== "directory") {
      this.omissions.push({ path, kind: inode.type });
      return undefined;
    }
    this.directoryCount += 1;
    this.#push(node, { kind: "directory" });
    if (this.#directories.has(inode.number)) {
      this.#listings.add(
        `${path}: directory inode ${String(inode.number)} is already listed at another path`,
      );
      return undefined;
    }
    this.#directories.add(inode.number);
    return { inode, path, sourcePath };
  }

  async #file(node: NamedNode): Promise<void> {
    const { inode } = node;
    this.fileCount += 1;
    const adapterKey = this.#nextKey();
    let content: FileLayout;
    try {
      content = await this.#layout(inode);
    } catch (cause: unknown) {
      const reason = problemDetail(cause);
      this.#contents.add(`${node.path}: ${reason}`);
      this.content.unavailable.set(adapterKey, reason);
      this.#push(node, {
        kind: "file",
        declaredSize: inode.size,
        limitations: [reason],
        layout: "unknown",
      });
      return;
    }
    const { firstStored, segments, holes } = content;
    const empty = segments === 0;
    const contiguous = segments === 1 && firstStored !== undefined;
    if (!contiguous) this.content.assembled.set(adapterKey, inode);
    if (inode.encrypted) this.#contents.add(`${node.path}: encrypted`);
    else this.expansion.add(inode.size);
    this.#push(node, {
      kind: "file",
      declaredSize: inode.size,
      byteOffset: firstStored?.offset ?? null,
      ...(contiguous || firstStored === undefined
        ? {}
        : { byteLength: firstStored.length }),
      limitations: contiguous || empty ? [] : [ASSEMBLED],
      layout: empty
        ? "empty"
        : contiguous
          ? "contiguous"
          : holes === 0
            ? "fragmented"
            : "sparse",
    });
  }

  async #layout(inode: Ext4Inode): Promise<FileLayout> {
    let firstStored: Ext4Segment | undefined;
    let segments = 0;
    let holes = 0;
    for await (const segment of this.volume.segments(inode)) {
      const { offset, length } = segment;
      segments += 1;
      if (offset === null) {
        holes += 1;
        continue;
      }
      if (offset + length > this.fileSize)
        throw ext4Malformed(
          `file data at byte ${String(offset)} is past the ${String(this.fileSize)} available image bytes`,
          offset,
          "i_block",
        );
      firstStored ??= segment;
    }
    return { firstStored, segments, holes };
  }

  async #symlink(node: NamedNode): Promise<void> {
    this.symlinkCount += 1;
    try {
      const target = await this.#target(node.inode);
      this.#chargePaths(target.length);
      this.#push(node, {
        kind: "symlink",
        linkTarget: observedSymlinkTarget(target),
      });
    } catch (cause: unknown) {
      const reason = problemDetail(cause);
      this.#targets.add(`${node.path}: ${reason}`);
      this.#push(node, { kind: "symlink", limitations: [reason] });
    }
  }

  async #target(inode: Ext4Inode): Promise<Buffer> {
    if (inode.encrypted)
      throw ext4Malformed(
        `symbolic link inode ${String(inode.number)} is encrypted`,
        inode.offset + 0x20,
        "i_flags",
      );
    if (inode.storesTargetInline) return inode.map.subarray(0, inode.size);
    if (inode.size > this.volume.superblock.blockSize)
      throw ext4Malformed(
        `symbolic link inode ${String(inode.number)} declares a ${String(inode.size)}-byte target`,
        inode.offset + 4,
        "i_size",
      );
    const parts: Buffer[] = [];
    for await (const { offset, length } of this.volume.segments(inode))
      parts.push(
        offset === null
          ? Buffer.alloc(length)
          : await this.volume.read(offset, length, "symbolic link target"),
      );
    return Buffer.concat(parts);
  }

  #nextKey(): string {
    return `ext4:${String(this.entries.length)}`;
  }

  #push(
    { inode, name, path, sourcePath, renamed }: NamedNode,
    facts: Pick<ArtifactEntry, "kind"> &
      Partial<
        Pick<
          ArtifactEntry,
          | "declaredSize"
          | "byteOffset"
          | "byteLength"
          | "limitations"
          | "linkTarget"
        >
      > & { readonly layout?: Ext4EntryMetadata["layout"] },
  ): void {
    const { layout, limitations = [], ...entry } = facts;
    const text = decodeUtf8PreservingBomOrNull(name);
    this.entries.push({
      declaredSize: null,
      encrypted: inode.encrypted,
      byteOffset: null,
      ...entry,
      path,
      sourcePath,
      compressedSize: null,
      executable: inode.type === "file" && (inode.mode & 0o111) !== 0,
      declaredIntegrity: null,
      unpacked: false,
      limitations: [
        ...limitations,
        ...(renamed
          ? [
              `The stored ext4 name is not a safe path segment and is listed as ${path.slice(path.lastIndexOf("/") + 1)}.`,
            ]
          : []),
      ],
      adapterKey: this.#nextKey(),
      formatMetadata: {
        kind: "ext4-entry",
        inode: inode.number,
        mode: inode.mode,
        uid: inode.uid,
        gid: inode.gid,
        links: inode.links,
        mtime: inode.modified,
        ...(layout === undefined ? {} : { layout }),
        ...(text === null ? { name_hex: name.toString("hex") } : {}),
      },
    });
  }
}

const ASSEMBLED =
  "ext4 file bytes are assembled from separated extents or holes; source_location covers only the first stored run when one exists.";

const volumeLimitations = (
  { blockCount, blockSize, features, state }: Ext4Superblock,
  fileSize: number,
): string[] => {
  const declared = blockCount * blockSize;
  return [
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

const toMetadata = (
  superblock: Ext4Superblock,
  tree: Ext4Tree,
): Ext4Metadata => ({
  kind: "ext4",
  uuid: superblock.uuid,
  volume_name: superblock.volumeName,
  last_mounted: superblock.lastMounted,
  block_size: superblock.blockSize,
  block_count: superblock.blockCount,
  inode_count: superblock.inodeCount,
  features: [...superblock.features],
  directory_count: tree.directoryCount,
  file_count: tree.fileCount,
  symlink_count: tree.symlinkCount,
  special_node_count: tree.omissions.length,
});
