import type { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import type { ArtifactFormatMetadata } from "../domain/artifactFormatMetadata.js";
import type { FilesystemImageReaderLimits } from "../domain/artifactReaderLimits.js";
import { Budget } from "../domain/budget.js";
import type {
  FilesystemImageNode,
  FilesystemImageRecord,
  FilesystemImageSource,
} from "../domain/filesystemImage.js";
import { imagePathSegment } from "../domain/imagePathSegment.js";
import { malformedInput, ParseFailureError } from "../domain/parseFailure.js";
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
import { artifactChunkSource } from "./ArtifactSegmentStream.js";
import type { ArtifactMemberLifecycle } from "./OwnedArtifactStream.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

export type FilesystemFileLayout =
  | "contiguous"
  | "fragmented"
  | "sparse"
  | "compressed"
  | "empty";

export interface FilesystemFileContent {
  readonly layout: FilesystemFileLayout;
  readonly firstStored:
    | { readonly offset: number; readonly length: number }
    | undefined;
}

export interface FilesystemImageVolume<Node extends FilesystemImageNode> {
  readonly root: () => Promise<Node>;
  readonly node: (number: number) => Promise<Node>;
  readonly records: (directory: Node) => AsyncIterable<FilesystemImageRecord>;
  readonly content: (file: Node) => Promise<FilesystemFileContent>;
  readonly target: (link: Node) => Promise<Buffer>;
  readonly chunks: (file: Node) => AsyncIterable<Buffer>;
}

export interface FilesystemEntryFacts {
  readonly inode: number;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly links: number;
  readonly mtime: number;
  readonly layout?: FilesystemFileLayout | "unknown";
  readonly name_hex?: string;
}

export interface FilesystemImageCounts {
  readonly directory_count: number;
  readonly file_count: number;
  readonly symlink_count: number;
  readonly special_node_count: number;
}

type FilesystemEntry = ArtifactEntry & {
  readonly formatMetadata: ArtifactFormatMetadata;
};

type FilesystemImageFormat = "ext4" | "erofs";

interface FilesystemImageDescription {
  readonly format: FilesystemImageFormat;
  readonly limits: FilesystemImageReaderLimits;
  readonly expandedBytes: number | undefined;
}

interface PendingDirectory<Node> {
  readonly inode: Node;
  readonly path: string;
  readonly sourcePath: string;
}

interface NamedNode<Node> {
  readonly inode: Node;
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

  report(format: string): string[] {
    return this.#count === 0
      ? []
      : [
          `${String(this.#count)} ${format} ${this.subject}; the first: ${this.#first}`,
        ];
  }
}

const limitCharge = (
  format: FilesystemImageFormat,
  field: keyof FilesystemImageReaderLimits,
  limits: FilesystemImageReaderLimits,
  unit: "bytes" | "count",
): ((amount: number) => void) => {
  const budget = new Budget(limits[field]);
  return (amount) =>
    budget.charge(amount, () =>
      artifactReaderLimitFailure(
        `artifact_limits.${format}.${field}`,
        limits[field],
        unit,
        { lowerBound: BigInt(budget.used) + BigInt(amount) },
        "capacity",
      ),
    );
};

const problemDetail = (cause: unknown): string => {
  if (cause instanceof ParseFailureError) return cause.message;
  throw cause;
};

export abstract class FilesystemImageArtifactReader<
  Node extends FilesystemImageNode,
  Volume extends FilesystemImageVolume<Node>,
  Metadata extends ArtifactFormatMetadata,
> extends PositionalArtifactReader<Metadata, FilesystemEntry> {
  override readonly format: FilesystemImageFormat;
  readonly #assembled = new Map<string, Node>();
  readonly #unavailable = new Map<string, string>();

  constructor(
    path: string,
    private readonly image: FilesystemImageDescription,
    admitted?: StableRegularFileDescriptor,
  ) {
    super(path, `${image.format} image`, admitted);
    this.format = image.format;
  }

  protected abstract openVolume(
    source: FilesystemImageSource,
    signal: AbortSignal | undefined,
  ): Promise<Volume>;

  protected abstract describeEntry(
    facts: FilesystemEntryFacts,
  ): ArtifactFormatMetadata;

  protected abstract describeVolume(
    volume: Volume,
    counts: FilesystemImageCounts,
  ): Metadata;

  protected abstract volumeLimitations(
    volume: Volume,
    fileSize: number,
  ): string[];

  protected override contentRefusal(
    entry: FilesystemEntry,
  ): ArtifactReaderFailure | undefined {
    const reason = this.#unavailable.get(entry.adapterKey);
    return reason === undefined
      ? super.contentRefusal(entry)
      : this.#unreadable(entry, reason);
  }

  protected override entrySource(
    entry: FilesystemEntry,
    carrier: StableRegularFileDescriptor,
    member: ArtifactMemberLifecycle,
  ): Readable | undefined {
    const inode = this.#assembled.get(entry.adapterKey);
    return inode === undefined
      ? undefined
      : artifactChunkSource(
          this.#chunks(entry, inode, carrier, member.signal),
          member,
        );
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<Metadata, FilesystemEntry>> {
    const carrier = await this.verifyCarrier(signal);
    const fileSize = carrier.initial.size;
    const { format, limits, expandedBytes } = this.image;
    this.#assembled.clear();
    this.#unavailable.clear();
    try {
      const volume = await this.openVolume(
        {
          fileSize,
          read: this.#read(carrier, signal),
          chargeMapping: limitCharge(format, "mapping_bytes", limits, "bytes"),
        },
        signal,
      );
      const tree = new FilesystemImageTree<Node>(volume, this.image, {
        assembled: this.#assembled,
        unavailable: this.#unavailable,
        describe: (facts) => this.describeEntry(facts),
      });
      await tree.walk(async (steps) => {
        if (steps % 256 === 0) await setImmediate();
        this.assertOpen(signal);
      });
      tree.expansion.admit(fileSize, expandedBytes);
      const limitations = [
        ...this.volumeLimitations(volume, fileSize),
        ...tree.limitations(),
      ];
      return {
        entries: tree.entries,
        omissions: tree.omissions,
        coverage: {
          status: limitations.length === 0 ? "complete" : "unknown",
          limitations,
        },
        formatMetadata: this.describeVolume(volume, tree.counts()),
      };
    } catch (cause: unknown) {
      throw cause instanceof ParseFailureError
        ? artifactParseFailure(cause, undefined, () => "capacity")
        : cause;
    }
  }

  #read(carrier: StableRegularFileDescriptor, signal?: AbortSignal) {
    return createExactArtifactRead(
      this.format,
      carrier.handle,
      carrier.initial.size,
      signal,
    );
  }

  async *#chunks(
    entry: FilesystemEntry,
    inode: Node,
    carrier: StableRegularFileDescriptor,
    signal: AbortSignal,
  ): AsyncGenerator<Buffer> {
    try {
      const volume = await this.openVolume(
        {
          fileSize: carrier.initial.size,
          read: this.#read(carrier, signal),
          chargeMapping: () => undefined,
        },
        signal,
      );
      yield* volume.chunks(inode);
    } catch (cause: unknown) {
      if (!(cause instanceof ParseFailureError)) throw cause;
      throw this.#unreadable(entry, cause.message, cause);
    }
  }

  #unreadable(
    entry: FilesystemEntry,
    reason: string,
    cause?: ParseFailureError,
  ): ArtifactEntryContentUnavailable {
    return new ArtifactEntryContentUnavailable(
      `${this.format} file ${entry.path} cannot be read: ${reason}`,
      reason,
      cause === undefined
        ? undefined
        : {
            cause,
            traversal: {
              status: "unknown",
              limitations: [
                `Stored content of at least one ${this.format} file could not be decoded; the file's own limitations say why.`,
              ],
            },
          },
    );
  }
}

class FilesystemImageTree<Node extends FilesystemImageNode> {
  readonly entries: FilesystemEntry[] = [];
  readonly omissions: ArtifactTraversalOmission[] = [];
  readonly expansion = new StoredArtifactExpansion();
  #directoryCount = 0;
  #fileCount = 0;
  #symlinkCount = 0;
  readonly #directories = new Set<number>();
  readonly #nodes = new RepeatedProblem(
    "directory record(s) could not be followed and are not listed",
  );
  readonly #listings = new RepeatedProblem(
    "directory listing(s) are incomplete",
  );
  readonly #contents = new RepeatedProblem(
    "file(s) are listed without readable content",
  );
  readonly #targets = new RepeatedProblem(
    "symbolic link target(s) could not be read",
  );
  readonly #chargeEntries: (amount: number) => void;
  readonly #chargeDirectories: (amount: number) => void;
  readonly #chargePaths: (amount: number) => void;

  constructor(
    private readonly volume: FilesystemImageVolume<Node>,
    private readonly image: FilesystemImageDescription,
    private readonly target: {
      readonly assembled: Map<string, Node>;
      readonly unavailable: Map<string, string>;
      readonly describe: (
        facts: FilesystemEntryFacts,
      ) => ArtifactFormatMetadata;
    },
  ) {
    const { format, limits } = image;
    this.#chargeEntries = limitCharge(format, "entry_count", limits, "count");
    this.#chargeDirectories = limitCharge(
      format,
      "directory_bytes",
      limits,
      "bytes",
    );
    this.#chargePaths = limitCharge(format, "path_bytes", limits, "bytes");
  }

  counts(): FilesystemImageCounts {
    return {
      directory_count: this.#directoryCount,
      file_count: this.#fileCount,
      symlink_count: this.#symlinkCount,
      special_node_count: this.omissions.length,
    };
  }

  limitations(): string[] {
    return [this.#listings, this.#nodes, this.#contents, this.#targets].flatMap(
      (problem) => problem.report(this.image.format),
    );
  }

  async walk(checkpoint: (steps: number) => Promise<void>): Promise<void> {
    const root = await this.volume.root();
    const { format } = this.image;
    if (root.type !== "directory")
      throw malformedInput(
        format,
        `${format} image is malformed: the root inode is not a directory`,
        { offset: root.offset, field: "i_mode" },
      );
    this.#directories.add(root.number);
    const stack: PendingDirectory<Node>[] = [
      { inode: root, path: "", sourcePath: "" },
    ];
    let steps = 0;
    while (stack.length > 0) {
      const directory = stack.pop()!;
      const used = new Set<string>();
      const children: PendingDirectory<Node>[] = [];
      try {
        this.#chargeDirectories(directory.inode.size);
        for await (const record of this.volume.records(directory.inode)) {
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

  async #add(
    record: FilesystemImageRecord,
    directory: PendingDirectory<Node>,
    used: Set<string>,
  ): Promise<PendingDirectory<Node> | undefined> {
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
    let inode: Node;
    try {
      inode = await this.volume.node(record.inode);
    } catch (cause: unknown) {
      this.#nodes.add(`${path}: ${problemDetail(cause)}`);
      return undefined;
    }
    const node: NamedNode<Node> = {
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
    this.#directoryCount += 1;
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

  async #file(node: NamedNode<Node>): Promise<void> {
    const { inode } = node;
    this.#fileCount += 1;
    const adapterKey = this.#nextKey();
    let content: FilesystemFileContent;
    try {
      content = await this.volume.content(inode);
    } catch (cause: unknown) {
      const reason = problemDetail(cause);
      this.#contents.add(`${node.path}: ${reason}`);
      this.target.unavailable.set(adapterKey, reason);
      this.#push(node, {
        kind: "file",
        declaredSize: inode.size,
        limitations: [reason],
        layout: "unknown",
      });
      return;
    }
    const { layout, firstStored } = content;
    const contiguous = layout === "contiguous";
    if (!contiguous) this.target.assembled.set(adapterKey, inode);
    if (inode.encrypted) this.#contents.add(`${node.path}: encrypted`);
    else this.expansion.add(inode.size);
    this.#push(node, {
      kind: "file",
      declaredSize: inode.size,
      byteOffset: firstStored?.offset ?? null,
      ...(contiguous || firstStored === undefined
        ? {}
        : { byteLength: firstStored.length }),
      limitations:
        layout === "fragmented" || layout === "sparse"
          ? [
              `${this.image.format} file bytes are assembled from separated extents or holes; source_location covers only the first stored run when one exists.`,
            ]
          : [],
      layout,
    });
  }

  async #symlink(node: NamedNode<Node>): Promise<void> {
    this.#symlinkCount += 1;
    try {
      const target = await this.#linkTarget(node.inode);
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

  async #linkTarget(inode: Node): Promise<Buffer> {
    if (!inode.encrypted) return this.volume.target(inode);
    const { format } = this.image;
    throw malformedInput(
      format,
      `symbolic link inode ${String(inode.number)} is encrypted`,
      { offset: inode.offset, field: "i_flags" },
    );
  }

  #nextKey(): string {
    return `${this.image.format}:${String(this.entries.length)}`;
  }

  #push(
    { inode, name, path, sourcePath, renamed }: NamedNode<Node>,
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
      > & { readonly layout?: FilesystemEntryFacts["layout"] },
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
              `The stored ${this.image.format} name is not a safe path segment and is listed as ${path.slice(path.lastIndexOf("/") + 1)}.`,
            ]
          : []),
      ],
      adapterKey: this.#nextKey(),
      formatMetadata: this.target.describe({
        inode: inode.number,
        mode: inode.mode,
        uid: inode.uid,
        gid: inode.gid,
        links: inode.links,
        mtime: inode.modified,
        ...(layout === undefined ? {} : { layout }),
        ...(text === null ? { name_hex: name.toString("hex") } : {}),
      }),
    });
  }
}
