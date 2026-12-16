import { readerCoverageFromLimitations } from "./ArtifactTraversalObservation.js";
import { ArtifactPreparation } from "./ArtifactPreparation.js";
import { Budget } from "../domain/budget.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import type { FileHandle } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import type { Readable } from "node:stream";
import {
  ArtifactEntryContentUnavailable,
  ArtifactReaderFailure,
  copyArtifactEntry,
  assertProducedEntry,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactTraversalOptions,
  ArtifactResourceScope,
  assertArtifactReadActive,
  ArtifactFileSource,
} from "../resources/index.js";
import { OwnedAsyncArtifactStreams } from "./OwnedAsyncArtifactStreams.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import type { ArtifactFormatMetadata } from "../domain/artifactFormatMetadata.js";
import type { UnityFsMetadata } from "../domain/formatMetadata/packageAndGameMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { UNITYFS_COMPRESSION_NONE } from "../domain/unityfsFormat.js";
import {
  decodeUnityFsCompressedBlock,
  readUnityFsBlocksInfo,
  readUnityFsHeader,
  UNITYFS_BLOCK_DECODED_BUDGET_BYTES,
  UNITYFS_BLOCK_ENCODED_BUDGET_BYTES,
  unityFsBlockCodec,
  unityFsFormatFailure,
  type UnityFsBlock,
  type UnityFsNode,
} from "./UnityFsStructures.js";
import { partitionPoint } from "../kernel/partitionPoint.js";

const CHUNK_BYTES = 64 * 1024;

type UnityFsEntry = ArtifactEntry & {
  readonly declaredSize: number;
  readonly formatMetadata: Extract<
    ArtifactFormatMetadata,
    { kind: "unityfs-entry" }
  >;
};
interface UnityFsEntryState {
  readonly entry: UnityFsEntry;
  readonly firstBlock: number;
  readonly lastBlock: number;
  /** The first block that keeps this member's content unreadable, if any. */
  readonly unavailableBlock: UnityFsBlock | undefined;
}

/** One descriptor, one admitted directory and one completed decoded-block cache. */
export class UnityFsArtifactReader implements ArtifactReader {
  readonly format = "unityfs" as const;
  readonly #scope = new ArtifactResourceScope();
  #entries = new Map<string, UnityFsEntryState>();
  readonly #streams = new OwnedAsyncArtifactStreams(
    this.#scope,
    "UnityFS",
    CHUNK_BYTES,
  );
  readonly #source: ArtifactFileSource;
  readonly #preparation = new ArtifactPreparation(
    (signal) => this.#prepare(signal),
    (signal) => this.#assertOpen(signal),
  );
  #header: UnityFsMetadata | undefined;
  #blocks: readonly UnityFsBlock[] = [];
  #coverageLimitations: readonly string[] = [];
  #dataStart = 0;
  #decodeBytes = new Budget(0);
  #remainingReadOperations = 0;
  #cachedBlock: { readonly index: number; readonly bytes: Buffer } | undefined;
  #closing = false;

  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    this.#source = new ArtifactFileSource(path, "UnityFS bundle", admitted);
  }

  formatMetadata(): UnityFsMetadata | undefined {
    return this.#header === undefined ? undefined : { ...this.#header };
  }

  async prepareContainer(
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#scope.run(async () => {
      this.#assertOpen(signal);
      await this.#source.bindSha256(expectedSha256, signal);
    });
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    const { initial } = await this.#scope.run(async () => {
      this.#assertOpen(signal);
      await this.#preparation.run(signal);
      return this.#source.read(signal);
    });
    this.#assertOpen(signal);
    // Members come from the declared bundle extent, so bytes past it belong to none.
    const bundleEnd = this.#header?.declared_size;
    const trailingBytes =
      bundleEnd === undefined ? 0 : initial.size - bundleEnd;
    const trailing =
      trailingBytes > 0
        ? [
            `${String(trailingBytes)} byte(s) after the declared UnityFS bundle, starting at offset ${String(bundleEnd)}, were not exposed as entries.`,
          ]
        : [];
    if (this.#header?.directory_status !== "available") {
      options?.onCoverage?.({
        status: "unknown",
        limitations: [
          this.#header?.directory_status === "encrypted"
            ? "UnityFS bundle declares asset-bundle encryption; member identities and contents remain unknown."
            : this.#header?.directory_status === "unsupported-layout"
              ? "UnityFS producer revision does not establish alignment or flag semantics; member identities remain unknown."
              : "UnityFS blocks-and-directory table uses an unsupported compression; member identities remain unknown.",
          ...trailing,
        ],
      });
      this.#assertOpen(signal);
      return;
    }
    let index = 0;
    for (const { entry } of this.#entries.values()) {
      if (index++ % 256 === 0) await setImmediate();
      this.#assertOpen(signal);
      yield copyArtifactEntry(entry);
    }
    // A close while paused at yield must not turn a cleared map into completion.
    this.#assertOpen(signal);
    options?.onCoverage?.(
      readerCoverageFromLimitations([
        ...this.#coverageLimitations,
        ...trailing,
      ]),
    );
  }

  async open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    return this.#scope.run(async () => {
      this.#assertOpen(signal);
      const state = this.#entries.get(entry.adapterKey);
      assertProducedEntry(
        entry,
        state?.entry,
        "UnityFS entry does not match its owning inventory",
      );
      // Validate carrier freshness even when a cached block or unavailable fact suffices.
      const { handle } = await this.#source.read(signal);
      this.#assertOpen(signal);
      if (state.entry.kind !== "file")
        throw new ArtifactReaderFailure(
          "unavailable",
          "UnityFS directory entries have no file contents",
        );
      if (state.unavailableBlock !== undefined)
        throw unavailableMember(state.entry, state.unavailableBlock);
      return this.#streams.open(signal, (active) =>
        this.#memberChunks(handle, state, active),
      );
    });
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#streams.close();
    await this.#scope.close();
    await this.#source.close();
    this.#entries.clear();
    this.#blocks = [];
    this.#coverageLimitations = [];
    this.#cachedBlock = undefined;
  }

  provenance(): readonly [] {
    return [];
  }

  #assertOpen(signal?: AbortSignal): void {
    assertArtifactReadActive(signal);
    if (this.#closing)
      throw new ArtifactReaderFailure(
        "unavailable",
        "UnityFS reader is closed",
      );
  }

  async #prepare(signal?: AbortSignal): Promise<void> {
    const { handle, initial } = await this.#source.read(signal);
    const header = await readUnityFsHeader(handle, initial.size, signal);
    if (header === undefined)
      throw unityFsFormatFailure("no complete UnityFS header");
    const status = header.layout.status;
    const metadata: UnityFsMetadata = {
      kind: "unityfs",
      signature: "UnityFS",
      format_version: header.formatVersion,
      player_version: header.playerVersion,
      engine_version: header.engineVersion,
      declared_size: header.declaredSize,
      flags: header.flags,
      blocks_info_compressed_size: header.compressedBlocksInfoSize,
      blocks_info_uncompressed_size: header.uncompressedBlocksInfoSize,
      blocks_info_at_end: header.blocksInfoAtEnd,
      data_start: null,
      block_count: null,
      data_hash: null,
      directory_status: status,
    };
    if (status !== "available") {
      await this.#source.read(signal);
      this.#assertOpen(signal);
      this.#header = metadata;
      this.#coverageLimitations = [];
      return;
    }
    const { dataHash, blocks, nodes, dataStart, limitations } =
      await readUnityFsBlocksInfo(handle, header, signal);
    const budget = artifactExpansionBudgetBytes(header.declaredSize);
    let streamBytes = 0n;
    for (const block of blocks) {
      streamBytes += BigInt(block.uncompressedSize);
      if (streamBytes > BigInt(budget))
        throw expansionLimit("declared virtual stream", streamBytes, budget);
    }
    const preparedMetadata: UnityFsMetadata = {
      ...metadata,
      data_hash: dataHash,
      block_count: blocks.length,
      data_start: dataStart,
    };
    // Keep the source block count above, but do not revisit zero-output rows
    // for every member. Parsed stream/compressed offsets remain authoritative.
    const readableBlocks = blocks.filter((block) => block.uncompressedSize > 0);
    const registered = await this.#registerNodes(
      nodes,
      readableBlocks,
      budget,
      signal,
    );
    await this.#source.read(signal);
    this.#assertOpen(signal);
    this.#header = preparedMetadata;
    this.#coverageLimitations = limitations;
    this.#dataStart = dataStart;
    this.#blocks = readableBlocks;
    this.#decodeBytes = new Budget(budget);
    this.#entries = registered.entries;
    this.#remainingReadOperations = registered.remainingReadOperations;
  }

  async #registerNodes(
    nodes: readonly UnityFsNode[],
    blocks: readonly UnityFsBlock[],
    budget: number,
    signal?: AbortSignal,
  ): Promise<{
    entries: Map<string, UnityFsEntryState>;
    remainingReadOperations: number;
  }> {
    const entries = new Map<string, UnityFsEntryState>();
    let readableBytes = 0n;
    for (let index = 0; index < nodes.length; index++) {
      if (index % 256 === 0) await setImmediate();
      this.#assertOpen(signal);
      const node = nodes[index]!;
      const firstBlock =
        node.size === 0 ? -1 : blockEndingAfter(blocks, node.offset);
      const lastBlock =
        node.size === 0
          ? -1
          : blockEndingAfter(blocks, node.offset + node.size - 1);
      if (node.size !== 0 && (firstBlock < 0 || lastBlock < firstBlock))
        throw unityFsFormatFailure("member has no block range");
      const unavailable = firstUnavailableBlock(blocks, firstBlock, lastBlock);
      const kind =
        (node.flags & 1) !== 0 ? ("directory" as const) : ("file" as const);
      if (kind === "file" && unavailable === undefined) {
        readableBytes += BigInt(node.size);
        if (readableBytes > BigInt(budget))
          throw expansionLimit(
            "readable members including aliases",
            readableBytes,
            budget,
          );
      }
      const adapterKey = `unityfs-entry:${String(index)}`;
      const entry = {
        path: node.path,
        sourcePath: node.path,
        kind,
        declaredSize: node.size,
        compressedSize: null,
        executable: false,
        encrypted: false,
        // These offsets address a decoded virtual stream, not the carrier.
        byteOffset: null,
        declaredIntegrity: null,
        unpacked: false,
        limitations: [],
        adapterKey,
        formatMetadata: {
          kind: "unityfs-entry",
          index,
          source_path: node.path,
          declared_offset: node.offset,
          flags: node.flags,
        },
      } satisfies UnityFsEntry;
      entries.set(adapterKey, {
        entry,
        firstBlock,
        lastBlock,
        unavailableBlock: unavailable,
      });
    }
    // Four ordinary passes over admitted blocks, nodes and plaintext chunks,
    // with a small-reader floor. Byte quotas alone cannot bound tiny-block I/O.
    const remainingReadOperations =
      4 *
      Math.max(
        1024,
        blocks.length +
          nodes.length +
          Math.ceil(Number(readableBytes) / CHUNK_BYTES),
      );
    return { entries, remainingReadOperations };
  }

  async *#memberChunks(
    handle: FileHandle,
    state: UnityFsEntryState,
    signal: AbortSignal,
  ): AsyncGenerator<Buffer> {
    const start = state.entry.formatMetadata.declared_offset;
    const end = start + state.entry.declaredSize;
    let delivered = 0,
      chunks = 0;
    for (
      let index = state.firstBlock;
      state.entry.declaredSize > 0 && index <= state.lastBlock;
      index++
    ) {
      this.#assertOpen(signal);
      const block = this.#blocks[index]!;
      const first = Math.max(start - block.streamStart, 0);
      const last = Math.min(end - block.streamStart, block.uncompressedSize);
      if (last <= first) continue;
      const plain =
        block.compression === UNITYFS_COMPRESSION_NONE
          ? undefined
          : await this.#decodedBlock(handle, index, signal);
      for (let offset = first; offset < last; offset += CHUNK_BYTES) {
        if (chunks++ % 64 === 0) await setImmediate();
        this.#assertOpen(signal);
        const size = Math.min(CHUNK_BYTES, last - offset);
        if (plain === undefined) this.#reserveMemberRead();
        const chunk =
          plain === undefined
            ? await readArtifactFileBytes(
                "unityfs",
                handle,
                this.#dataStart + block.compressedStart + offset,
                size,
                this.#dataStart + block.compressedStart + block.compressedSize,
                signal,
              )
            : // Cached buffers remain reader-owned; consumers receive independent chunks.
              Buffer.from(plain.subarray(offset, offset + size));
        delivered += chunk.length;
        yield chunk;
      }
    }
    if (delivered !== state.entry.declaredSize)
      throw unityFsFormatFailure("member ended before its declared size");
    await this.#source.read(signal);
  }

  async #decodedBlock(
    handle: FileHandle,
    index: number,
    signal: AbortSignal,
  ): Promise<Buffer> {
    if (this.#cachedBlock?.index === index) return this.#cachedBlock.bytes;
    const block = this.#blocks[index]!;
    const exhausted = () =>
      expansionLimit(
        "cumulative block decoding",
        BigInt(block.uncompressedSize),
        this.#decodeBytes.remaining,
      );
    if (block.uncompressedSize > this.#decodeBytes.remaining) throw exhausted();
    // Charge attempts too, before I/O/allocation; failed/cancelled work is not free.
    this.#reserveMemberRead();
    this.#decodeBytes.charge(block.uncompressedSize, exhausted);
    const encoded = await readArtifactFileBytes(
      "unityfs",
      handle,
      this.#dataStart + block.compressedStart,
      block.compressedSize,
      this.#dataStart + block.compressedStart + block.compressedSize,
      signal,
    );
    // Member admission excluded unsupported blocks, and plain blocks stream directly.
    const bytes = await decodeUnityFsCompressedBlock(
      unityFsBlockCodec(block.compression)!,
      encoded,
      block.uncompressedSize,
      signal,
    );
    this.#assertOpen(signal);
    this.#cachedBlock = { index, bytes };
    return bytes;
  }

  #reserveMemberRead(): void {
    if (this.#remainingReadOperations <= 0)
      throw new ArtifactReaderFailure(
        "limit",
        "UnityFS exceeds its directory-and-chunk I/O work budget",
        { boundary: "capacity" },
      );
    this.#remainingReadOperations--;
  }
}

const expansionLimit = (
  stage: string,
  bytes: bigint,
  budget: number,
): ArtifactReaderFailure =>
  new ArtifactReaderFailure(
    "limit",
    `UnityFS ${stage} requires ${String(bytes)} bytes, exceeding the ${String(budget)}-byte plaintext-work budget`,
  );

/** First nonempty block containing the selected virtual byte. */
const blockEndingAfter = (
  blocks: readonly UnityFsBlock[],
  offset: number,
): number => {
  const low = partitionPoint(blocks.length, (middle) => {
    const block = blocks[middle]!;
    return block.streamStart + block.uncompressedSize <= offset;
  });
  return low < blocks.length ? low : -1;
};

/** Name the per-block bound that refused a member, with both sizes. */
const budgetRefusal = (
  index: string,
  compression: string,
  block: UnityFsBlock,
): readonly [string, string] => {
  const [side, declared, budget] =
    block.unavailable === "encoded-budget"
      ? ["encoded", block.compressedSize, UNITYFS_BLOCK_ENCODED_BUDGET_BYTES]
      : ["decoded", block.uncompressedSize, UNITYFS_BLOCK_DECODED_BUDGET_BYTES];
  return [
    `UnityFS directory entry ${index} lies in a compressed block of ${String(declared)} ${side} bytes, above the ${String(budget)}-byte per-block ${side} budget`,
    `UnityFS member lies in a compression ${compression} block above the ${String(budget)}-byte per-block ${side} budget; this release has no override, and no content hash or child artifact was produced.`,
  ];
};

/** Explain, once, why a member's content was not read. */
const unavailableMember = (
  entry: UnityFsEntry,
  block: UnityFsBlock,
): ArtifactEntryContentUnavailable => {
  const index = String(entry.formatMetadata.index);
  const compression = String(block.compression);
  const [message, limitation] =
    block.unavailable === "unsupported-compression"
      ? [
          `UnityFS directory entry ${index} requires unsupported compression ${compression}`,
          `UnityFS member compression ${compression} is unsupported; no content hash or child artifact was produced.`,
        ]
      : budgetRefusal(index, compression, block);
  return new ArtifactEntryContentUnavailable(message, limitation, {
    traversal: { status: "unknown", limitations: [limitation] },
  });
};

/** Prefix counts avoid scanning every block for every small or overlapping node. */
const firstUnavailableBlock = (
  blocks: readonly UnityFsBlock[],
  first: number,
  last: number,
): UnityFsBlock | undefined => {
  if (first < 0) return undefined;
  const before = first === 0 ? 0 : blocks[first - 1]!.unavailableCount;
  if (blocks[last]!.unavailableCount === before) return undefined;
  const index =
    first +
    partitionPoint(
      last - first,
      (offset) => !(blocks[first + offset]!.unavailableCount > before),
    );
  return blocks[index];
};
