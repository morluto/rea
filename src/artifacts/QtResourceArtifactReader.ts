import type { FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { constants, createInflate, createZstdDecompress } from "node:zlib";

import { isAborted } from "../domain/analysisErrorCore.js";
import {
  DEFAULT_QT_RESOURCE_READER_LIMITS,
  type QtResourceReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import { Budget } from "../domain/budget.js";
import {
  ZSTANDARD_MAXIMUM_HEADER_BYTES,
  zstandardDeclaredContentBytes,
} from "../domain/compression/zstandardFrameWire.js";
import { ZSTANDARD_WINDOW_LOG_MAX } from "../domain/compression/zstandardExactFrame.js";
import type {
  QtResourceEntryMetadata,
  QtResourceMetadata,
} from "../domain/formatMetadata/packageAndGameMetadata.js";
import { imagePathSegment } from "../domain/imagePathSegment.js";
import {
  QT_RESOURCE_LATEST_VERSION,
  qtResourceHeaderBytes,
  qtResourceNameOffsets,
  readQtResourceHeader,
  readQtResourceName,
  readQtResourceTree,
  readQtResourceVersion,
  type QtResourceCollection,
  type QtResourceFileNode,
  type QtResourceHeader,
} from "../domain/qtResourceFormat.js";
import { unaccountedBytes } from "../domain/unaccountedBytes.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { readFileHandleChunks } from "../filesystem/readFileHandleChunks.js";
import {
  ArtifactEntryContentUnavailable,
  ArtifactReaderFailure,
  artifactReaderLimitFailure,
  assertArtifactReadActive,
  malformedArtifactFor,
  truncatedArtifactFor,
  unsupportedArtifact,
  type ArtifactEntry,
} from "../resources/index.js";
import {
  createBoundedArtifactRead,
  readArtifactFileBytes,
} from "./ArtifactFileRange.js";
import { splitArtifactReaderAdmission } from "./ArtifactReaderAdmission.js";
import { readerCoverageFromLimitations } from "./ArtifactTraversalObservation.js";
import { StoredArtifactExpansion } from "./artifactExpansionAdmission.js";
import {
  decodedArtifactMemberSource,
  type ArtifactMemberLifecycle,
  type DecodedMemberReadState,
} from "./OwnedArtifactStream.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";
import type { QtResourceAdmission } from "./QtResourceLocation.js";

const FORMAT = "qt-rcc";
const LABEL = "Qt resource file";
const LENGTH_BYTES = 4;
const ENTRY_HEADER_BYTES = LENGTH_BYTES + ZSTANDARD_MAXIMUM_HEADER_BYTES;
const LANGUAGE_ANY = 0;
const LANGUAGE_C = 1;

const malformed = malformedArtifactFor(FORMAT, LABEL);
const truncated = truncatedArtifactFor(FORMAT, LABEL);

interface Extent {
  readonly offset: number;
  readonly size: number;
}

interface QtResourceEntry extends ArtifactEntry {
  readonly extent: Extent;
  readonly storedOffset: number;
  readonly storedBytes: number;
  readonly compression: QtResourceFileNode["compression"];
  readonly problem: string | undefined;
}

interface StandaloneResources {
  readonly header: QtResourceHeader;
  readonly collection: QtResourceCollection;
  readonly tables: readonly Extent[];
  readonly limitations: readonly string[];
}

interface StoredContent {
  readonly extent: Extent;
  readonly offset: number;
  readonly bytes: number;
  readonly size: number | null;
  readonly problem?: string;
}

const NO_CONTENT: Omit<StoredContent, "problem"> = {
  extent: { offset: 0, size: 0 },
  offset: 0,
  bytes: 0,
  size: null,
};

type QtResourceLimit = keyof QtResourceReaderLimits;

export class QtResourceArtifactReader extends PositionalArtifactReader<
  QtResourceMetadata,
  QtResourceEntry
> {
  override readonly format = FORMAT;
  readonly #embedded: readonly QtResourceCollection[] | undefined;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor | QtResourceAdmission,
    private readonly limits: QtResourceReaderLimits = DEFAULT_QT_RESOURCE_READER_LIMITS,
    private readonly expandedBytes?: number,
  ) {
    const { source, format } = splitArtifactReaderAdmission(admitted);
    super(path, LABEL, source);
    this.#embedded = format?.collections;
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<QtResourceMetadata, QtResourceEntry>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const standalone =
      this.#embedded === undefined
        ? await this.#standalone(handle, initial.size, signal)
        : undefined;
    const collections = this.#embedded ?? [standalone!.collection];
    const entries = await this.#entries(
      handle,
      initial.size,
      collections,
      signal,
    );
    const expansion = new StoredArtifactExpansion();
    for (const { declaredSize } of entries) expansion.add(declaredSize);
    expansion.admit(initial.size, this.expandedBytes);
    return {
      entries,
      coverage: readerCoverageFromLimitations([
        ...(standalone?.limitations ?? []),
        ...contentLimitations(entries),
        ...(standalone === undefined
          ? []
          : unusedBytes(
              qtResourceHeaderBytes(standalone.header.version),
              initial.size,
              [...standalone.tables, ...entries.map(({ extent }) => extent)],
            )),
      ]),
      formatMetadata: {
        kind: FORMAT,
        embedded: standalone === undefined,
        format_version: standalone?.header.version ?? null,
        flags: standalone?.header.flags ?? null,
        collections: collections.map((collection) => {
          const files = collection.nodes.filter(({ kind }) => kind === "file");
          return {
            node_bytes: collection.nodeBytes,
            tree_offset: collection.treeOffset,
            names_offset: collection.namesOffset,
            data_offset: collection.dataOffset,
            file_count: files.length,
            directory_count: collection.nodes.length - files.length,
          };
        }),
      },
    };
  }

  protected override contentRefusal(
    entry: QtResourceEntry,
  ): ArtifactReaderFailure | undefined {
    return entry.problem === undefined
      ? undefined
      : new ArtifactEntryContentUnavailable(
          `Qt resource ${entry.path} cannot be read: ${entry.problem}`,
          `The content of this Qt resource is unknown: ${entry.problem}`,
        );
  }

  protected override entrySource(
    entry: QtResourceEntry,
    { handle }: StableRegularFileDescriptor,
    member: ArtifactMemberLifecycle,
  ): Readable | undefined {
    return entry.compression === "none"
      ? undefined
      : decodedArtifactMemberSource(member, (onStateChange) =>
          decodedChunks(entry, handle, member, onStateChange),
        );
  }

  #charge(limit: QtResourceLimit, unit: "bytes" | "count") {
    const budget = new Budget(this.limits[limit]);
    return (amount: number): void =>
      budget.charge(amount, () =>
        artifactReaderLimitFailure(
          `artifact_limits.qt_rcc.${limit}`,
          budget.maximum,
          unit,
          { lowerBound: BigInt(budget.used) + BigInt(amount) },
          "capacity",
        ),
      );
  }

  async #standalone(
    handle: FileHandle,
    size: number,
    signal: AbortSignal | undefined,
  ): Promise<StandaloneResources> {
    const header = await readHeader(handle, size, signal);
    const { version, treeOffset, dataOffset, namesOffset } = header;
    const headerBytes = qtResourceHeaderBytes(version);
    const chargeDirectory = this.#charge("directory_bytes", "bytes");
    const table = async (offset: number): Promise<Buffer> => {
      if (offset < headerBytes)
        throw malformed("a table starts inside the header", { offset });
      const end = Math.min(
        size,
        ...[treeOffset, dataOffset, namesOffset].filter(
          (other) => other > offset,
        ),
      );
      if (offset >= end)
        throw truncated("a table starts after the end of the file", {
          offset,
          availableBytes: 0,
          requiredBytes: 1,
        });
      chargeDirectory(end - offset);
      return readArtifactFileBytes(
        FORMAT,
        handle,
        offset,
        end - offset,
        end,
        signal,
      );
    };
    const nodeBytes = version === 1 ? 14 : 22;
    const tree = readQtResourceTree(
      await table(treeOffset),
      nodeBytes,
      this.limits.entry_count,
    );
    if (tree.state === "limit")
      throw artifactReaderLimitFailure(
        "artifact_limits.qt_rcc.entry_count",
        this.limits.entry_count,
        "count",
        { lowerBound: BigInt(this.limits.entry_count) + 1n },
        "capacity",
      );
    if (tree.state === "short")
      throw truncated("the directory tree is cut short", {
        offset: treeOffset,
        availableBytes: size - treeOffset,
        requiredBytes: tree.requiredBytes,
      });
    if (tree.state === "invalid")
      throw malformed(`directory tree ${tree.reason}`, { offset: treeOffset });
    const names = new Map<number, string>();
    const tables = [
      { offset: treeOffset, size: tree.nodes.length * nodeBytes },
    ];
    let mismatched = 0;
    if (tree.nodes.length > 1) {
      const bytes = await table(namesOffset);
      for (const offset of qtResourceNameOffsets(tree.nodes)) {
        const name = readQtResourceName(bytes, offset);
        if (name === undefined)
          throw malformed("a name lies outside the name table", {
            offset: namesOffset + offset,
          });
        if (!name.hashMatches) mismatched += 1;
        names.set(offset, name.text);
        tables.push({ offset: namesOffset + offset, size: name.end - offset });
      }
    }
    const dataInHeader = dataOffset < headerBytes;
    return {
      header,
      tables,
      limitations: [
        ...(dataInHeader
          ? [
              `The header places the data table at offset ${String(dataOffset)}, inside the header itself.`,
            ]
          : []),
        ...(mismatched === 0
          ? []
          : [
              `${String(mismatched)} stored name(s) do not match their hash, so Qt cannot look those files up by path.`,
            ]),
      ],
      collection: {
        nodeBytes,
        treeOffset,
        namesOffset,
        dataOffset: dataInHeader ? null : dataOffset,
        nodes: tree.nodes,
        names,
      },
    };
  }

  async #entries(
    handle: FileHandle,
    size: number,
    collections: readonly QtResourceCollection[],
    signal: AbortSignal | undefined,
  ): Promise<QtResourceEntry[]> {
    const chargeEntries = this.#charge("entry_count", "count");
    const chargePaths = this.#charge("path_bytes", "bytes");
    const read = createBoundedArtifactRead(FORMAT, handle, size, signal);
    const entries: QtResourceEntry[] = [];
    const resourcePaths = new ResourcePaths();
    for (const [collectionIndex, collection] of collections.entries()) {
      const { nodes, names } = collection;
      const dataTable = dataTableRange(collection, size);
      chargeEntries(nodes.length);
      const paths: { path: string; sourcePath: string }[] = [
        { path: "", sourcePath: "" },
      ];
      for (const [index, node] of nodes.entries()) {
        if (index === 0) continue;
        assertArtifactReadActive(signal);
        const parent = paths[node.parent]!;
        const name = names.get(node.nameOffset)!;
        const { segment } = imagePathSegment(
          name,
          index,
          new Set(),
          parent.path === "",
        );
        const sourcePath = `${parent.sourcePath}/${name}`;
        const joined = `${parent.path === "" ? "" : `${parent.path}/`}${segment}`;
        const path =
          node.kind === "directory"
            ? resourcePaths.directory(joined)
            : resourcePaths.file(`${joined}${localeSuffix(node)}`);
        chargePaths(Buffer.byteLength(path) + Buffer.byteLength(sourcePath));
        paths[index] = { path, sourcePath };
        if (node.kind === "directory") continue;
        const content = await storedContent(node, dataTable, read);
        entries.push({
          path,
          sourcePath: `:${sourcePath}`,
          kind: "file",
          declaredSize: content.size,
          compressedSize: node.compression === "none" ? null : content.bytes,
          executable: false,
          encrypted: false,
          byteOffset: content.size === null ? null : content.offset,
          ...(content.size === null ? {} : { byteLength: content.bytes }),
          declaredIntegrity: null,
          unpacked: false,
          limitations: [],
          adapterKey: `${FORMAT}:${String(collectionIndex)}:${String(index)}`,
          formatMetadata: entryMetadata(node, collectionIndex),
          extent: content.extent,
          storedOffset: content.offset,
          storedBytes: content.bytes,
          compression: node.compression,
          problem: content.problem,
        });
      }
    }
    return entries;
  }
}

const readHeader = async (
  handle: FileHandle,
  size: number,
  signal: AbortSignal | undefined,
): Promise<QtResourceHeader> => {
  const read = createBoundedArtifactRead(FORMAT, handle, size, signal);
  const short = (availableBytes: number, requiredBytes: number) =>
    truncated("the header is cut short", {
      offset: 0,
      availableBytes,
      requiredBytes,
    });
  const prefix = await read(
    0,
    qtResourceHeaderBytes(QT_RESOURCE_LATEST_VERSION),
  );
  if (prefix.length < 8) throw short(prefix.length, qtResourceHeaderBytes(1));
  const version = readQtResourceVersion(prefix);
  if (version < 1 || version > QT_RESOURCE_LATEST_VERSION)
    throw unsupportedArtifact(
      FORMAT,
      `Qt resource format version ${String(version)} is not supported; versions 1 to ${String(QT_RESOURCE_LATEST_VERSION)} are.`,
      { offset: 4, field: "version" },
    );
  const required = qtResourceHeaderBytes(version);
  if (prefix.length < required) throw short(prefix.length, required);
  return readQtResourceHeader(prefix);
};

interface DataTableRange {
  readonly start: number;
  readonly end: number;
}

const dataTableRange = (
  { dataOffset: start, treeOffset, namesOffset }: QtResourceCollection,
  fileBytes: number,
): DataTableRange | null =>
  start === null
    ? null
    : {
        start,
        end: Math.min(
          fileBytes,
          ...[treeOffset, namesOffset].filter((other) => other >= start),
        ),
      };

const storedContent = async (
  { compression, dataOffset }: QtResourceFileNode,
  table: DataTableRange | null,
  read: (offset: number, length: number) => Promise<Buffer>,
): Promise<StoredContent> => {
  if (table === null)
    return {
      ...NO_CONTENT,
      problem: "the start of its data table could not be established",
    };
  const start = table.start + dataOffset;
  if (start + LENGTH_BYTES > table.end)
    return {
      ...NO_CONTENT,
      problem: "it starts after the end of its data table",
    };
  const header = await read(
    start,
    Math.min(ENTRY_HEADER_BYTES, table.end - start),
  );
  const reader = new BinaryReader(header, false, FORMAT);
  const bytes = reader.u32(0);
  const offset = start + LENGTH_BYTES;
  if (bytes > table.end - offset)
    return {
      ...NO_CONTENT,
      problem: "it ends after the end of its data table",
    };
  const extent = { offset: start, size: LENGTH_BYTES + bytes };
  if (compression === "none") return { extent, offset, bytes, size: bytes };
  const stored = header.subarray(LENGTH_BYTES, LENGTH_BYTES + bytes);
  const size =
    compression === "zstd"
      ? zstandardDeclaredContentBytes(stored)
      : stored.length < LENGTH_BYTES
        ? null
        : reader.u32(LENGTH_BYTES);
  if (size === null)
    return {
      ...NO_CONTENT,
      extent,
      problem: `its ${compression} data does not start with a decompressed size`,
    };
  return compression === "zstd"
    ? { extent, offset, bytes, size }
    : {
        extent,
        offset: offset + LENGTH_BYTES,
        bytes: bytes - LENGTH_BYTES,
        size,
      };
};

const localeSuffix = ({ language, territory }: QtResourceFileNode): string =>
  territory === 0 && (language === LANGUAGE_C || language === LANGUAGE_ANY)
    ? ""
    : `@lang${String(language)}-territory${String(territory)}`;

class ResourcePaths {
  readonly #files = new Set<string>();
  readonly #directories = new Set<string>();
  readonly #copies = new Map<string, number>();

  file(path: string): string {
    const free = this.#free(
      path,
      (candidate) =>
        !this.#files.has(candidate) && !this.#directories.has(candidate),
    );
    this.#files.add(free);
    return free;
  }

  directory(path: string): string {
    const free = this.#free(path, (candidate) => !this.#files.has(candidate));
    this.#directories.add(free);
    return free;
  }

  #free(path: string, isFree: (candidate: string) => boolean): string {
    if (isFree(path)) return path;
    let copy = this.#copies.get(path) ?? 2;
    while (!isFree(`${path}@${String(copy)}`)) copy += 1;
    this.#copies.set(path, copy + 1);
    return `${path}@${String(copy)}`;
  }
}

const entryMetadata = (
  node: QtResourceFileNode,
  collection: number,
): QtResourceEntryMetadata => ({
  kind: "qt-rcc-entry",
  collection,
  compression: node.compression,
  language: node.language,
  territory: node.territory,
  modified_ms: node.modifiedMs,
});

const contentLimitations = (
  entries: readonly QtResourceEntry[],
): readonly string[] => {
  const problems = new Map<string, number>();
  for (const { problem } of entries)
    if (problem !== undefined)
      problems.set(problem, (problems.get(problem) ?? 0) + 1);
  return [...problems].map(
    ([problem, count]) =>
      `The content of ${String(count)} listed file(s) is unknown: ${problem}.`,
  );
};

const unusedBytes = (
  headerBytes: number,
  fileBytes: number,
  extents: readonly Extent[],
): readonly string[] => {
  const unused = unaccountedBytes(headerBytes, fileBytes, extents);
  return unused.firstOffset === null
    ? []
    : [
        `${String(unused.bytes)} byte(s) in ${String(unused.ranges)} range(s), the first at offset ${String(unused.firstOffset)}, belong to no table and no file and were not listed.`,
      ];
};

async function* decodedChunks(
  entry: QtResourceEntry,
  handle: FileHandle,
  { signal, cancellationFailure }: ArtifactMemberLifecycle,
  onStateChange: (state: DecodedMemberReadState) => void,
): AsyncGenerator<Buffer> {
  const damaged = (cause?: unknown): ArtifactReaderFailure => {
    const limitation = `The ${entry.compression} data of ${entry.path} does not decompress to its declared ${String(entry.declaredSize)} bytes.`;
    return new ArtifactEntryContentUnavailable(limitation, limitation, {
      cause,
      traversal: { status: "unknown", limitations: [limitation] },
    });
  };
  if (entry.storedBytes === 0) throw damaged();
  const decoder =
    entry.compression === "zlib"
      ? createInflate()
      : createZstdDecompress({
          params: { [constants.ZSTD_d_windowLogMax]: ZSTANDARD_WINDOW_LOG_MAX },
        });
  let sourceFailure: { readonly cause: unknown } | undefined;
  const observed = {
    read: async (...range: unknown[]) => {
      try {
        return await Reflect.apply(handle.read, handle, range);
      } catch (cause: unknown) {
        sourceFailure = { cause };
        throw cause;
      }
    },
  } as Pick<FileHandle, "read">;
  const stored = readFileHandleChunks(observed, {
    start: entry.storedOffset,
    end: entry.storedOffset + entry.storedBytes - 1,
    signal,
    cancellationFailure,
  });
  const pumping = pipeline(stored, decoder);
  void pumping.catch(() => undefined);
  let delivered = 0;
  onStateChange("pending");
  try {
    for await (const chunk of decoder as AsyncIterable<Buffer>) {
      if (isAborted(signal)) throw cancellationFailure(signal.reason);
      delivered += chunk.length;
      if (delivered > entry.declaredSize!) throw damaged();
      onStateChange("idle");
      yield chunk;
      onStateChange("pending");
    }
    await pumping;
    if (delivered !== entry.declaredSize) throw damaged();
  } catch (cause: unknown) {
    onStateChange("failed");
    if (sourceFailure !== undefined) throw sourceFailure.cause;
    throw cause instanceof ArtifactReaderFailure ? cause : damaged(cause);
  } finally {
    decoder.destroy();
    await pumping.catch(() => undefined);
  }
}
