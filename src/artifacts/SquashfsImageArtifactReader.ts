import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import type {
  SquashfsEntryMetadata,
  SquashfsImageMetadata,
} from "../domain/formatMetadata/firmwareMetadata.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { observedSymlinkTarget } from "../domain/symlinkTarget.js";
import { unaccountedBytes } from "../domain/unaccountedBytes.js";
import {
  parseSquashfsImage,
  squashfsFileChunks,
  SQUASHFS_DATA_BLOCK_COUNT_LIMIT,
  SQUASHFS_INODE_COUNT_LIMIT,
  SQUASHFS_DIRECTORY_DEPTH_LIMIT,
  type SquashfsEntry,
  type SquashfsFragmentTail,
  type SquashfsImage,
  type SquashfsParseError,
} from "../domain/firmware/squashfsImage.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import type { ArtifactTraversalOmissionKind } from "../domain/artifactGraph.js";
import {
  artifactReadCancelledBy,
  artifactReaderLimitFailure,
  assertArtifactReadActive,
  ArtifactReaderFailure,
  copyArtifactEntry,
  malformedArtifact,
  truncatedArtifact,
  assertProducedEntry,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactTraversalOmission,
  type ArtifactTraversalOptions,
  ArtifactResourceScope,
  ArtifactFileSource,
} from "../resources/index.js";
import { ArtifactPreparation } from "./ArtifactPreparation.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import {
  ArtifactStreamLifecycle,
  checkedArtifactMemberStream,
  decodedArtifactMemberSource,
  ownArtifactStream,
} from "./OwnedArtifactStream.js";

type FragmentExtent = { readonly offset: number; readonly size: number };

const FORMAT = "squashfs";
const LABEL = "SquashFS image";
/** Decoded fragment blocks kept for reuse; each is at most the 1 MiB block size. */
const FRAGMENT_CACHE_BLOCKS = 16;

const fragmentKey = (tail: SquashfsFragmentTail): string => {
  return [tail.offset, tail.storedSize, tail.uncompressed].join(":");
};

type SquashfsArtifactEntry = ArtifactEntry & {
  readonly inode: SquashfsEntry;
  readonly formatMetadata: SquashfsEntryMetadata;
};

const OMITTED_KINDS: Readonly<
  Partial<Record<SquashfsEntry["kind"], ArtifactTraversalOmissionKind>>
> = {
  "block-device": "block-device",
  "char-device": "character-device",
  fifo: "fifo",
  socket: "socket",
};

/** Inventory a SquashFS 4.0 image and stream its regular files. */
export class SquashfsImageArtifactReader implements ArtifactReader {
  readonly format = "squashfs" as const;
  readonly #scope = new ArtifactResourceScope();
  readonly #entries = new Map<string, SquashfsArtifactEntry>();
  readonly #omissions: ArtifactTraversalOmission[] = [];
  readonly #lifecycle = new ArtifactStreamLifecycle(LABEL);
  readonly #source: ArtifactFileSource;
  readonly #preparation = new ArtifactPreparation(
    (signal) => this.#prepare(signal),
    (signal) => this.#assertOpen(signal),
  );
  readonly #expandedBytes: number | undefined;
  #image: SquashfsImage | undefined;
  /** Plaintext work admitted so far against `#budget`. */
  #workBytes = 0;
  #budget = 0;
  /** Recently decoded fragment blocks, least recently used first. */
  readonly #fragmentCache = new Map<string, Buffer>();
  /** Distinct declared tail extents, credited once per physical fragment. */
  #fragmentReservations = new Map<string, FragmentExtent[]>();

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytes?: number,
  ) {
    this.#source = new ArtifactFileSource(path, LABEL, admitted);
    this.#expandedBytes = expandedBytes;
  }

  formatMetadata(): SquashfsImageMetadata | undefined {
    return this.#image === undefined ? undefined : toMetadata(this.#image);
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
    await this.#scope.run(async () => {
      this.#assertOpen(signal);
      await this.#preparation.run(signal);
      await this.#source.read(signal);
    });
    this.#assertOpen(signal);
    const image = this.#image;
    for (const omission of this.#omissions)
      options?.onOmission?.({ ...omission });
    options?.onCoverage?.({
      status: image?.inventory === "available" ? "complete" : "unknown",
      limitations: [...(image?.limitations ?? [])],
    });
    let index = 0;
    for (const entry of this.#entries.values()) {
      if (index % 256 === 0) await setImmediate();
      index += 1;
      this.#assertOpen(signal);
      yield copyArtifactEntry(publicEntry(entry));
    }
    this.#assertOpen(signal);
  }

  async open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    return this.#scope.run(async () => {
      this.#assertOpen(signal);
      const stored = this.#entries.get(entry.adapterKey);
      assertProducedEntry(
        entry,
        stored,
        "SquashFS entry does not match its owning inventory",
      );
      const image = this.#image;
      const content = stored.inode.content;
      if (stored.kind !== "file" || content === null || image === undefined)
        throw new ArtifactReaderFailure(
          "unavailable",
          `${LABEL} entry ${stored.path} has no file content`,
        );
      const { handle, initial } = await this.#source.read(signal);
      this.#assertOpen(signal);
      const lifecycle = this.#lifecycle.member(signal);
      const { signal: streamSignal, cancellationFailure } = lifecycle;
      const size = initial.size;
      const chunks = squashfsFileChunks(
        image.superblock,
        content,
        (offset, length) =>
          readArtifactFileBytes(
            FORMAT,
            handle,
            offset,
            length,
            size,
            streamSignal,
          ),
        () => {
          if (streamSignal.aborted)
            throw cancellationFailure(streamSignal.reason);
        },
        (tail, decode) => this.#fragmentBlock(tail, decode),
      );
      // A paused stream is idle between chunks, so cancellation destroys it
      // there; a pending read or decode reports its own outcome.
      const source = decodedArtifactMemberSource(lifecycle, (onStateChange) =>
        (async function* () {
          try {
            for (;;) {
              onStateChange("pending");
              let step: IteratorResult<Buffer>;
              try {
                if (streamSignal.aborted)
                  throw cancellationFailure(streamSignal.reason);
                step = await chunks.next();
                onStateChange("idle");
              } catch (cause) {
                onStateChange("failed");
                if (cause instanceof ParseFailureError)
                  throw parseFailure(cause as SquashfsParseError);
                if (artifactReadCancelledBy(cause, streamSignal))
                  throw cancellationFailure(streamSignal.reason);
                throw cause;
              }
              if (step.done === true) return;
              if (streamSignal.aborted)
                throw cancellationFailure(streamSignal.reason);
              yield step.value;
            }
          } finally {
            await chunks.return(undefined);
          }
        })(),
      );
      const output = checkedArtifactMemberStream(
        stored,
        LABEL,
        (detail) => formatFailure(detail),
        () => lifecycle.verify((active) => this.#source.read(active)),
      );
      ownArtifactStream(source, output, {
        scope: this.#scope,
        signal: streamSignal,
        cancellationFailure,
        label: LABEL,
      });
      return output;
    });
  }

  async close(): Promise<void> {
    this.#lifecycle.close();
    await this.#scope.close();
    await this.#source.close();
    this.#entries.clear();
    this.#omissions.length = 0;
    this.#fragmentCache.clear();
    this.#fragmentReservations.clear();
    this.#image = undefined;
  }

  /**
   * Reuse a fragment block decoded for another file. A block decoded again
   * after leaving the cache is charged against the expanded-bytes allowance,
   * so files sharing one block cannot multiply decoding past it.
   */
  async #fragmentBlock(
    tail: SquashfsFragmentTail,
    decode: () => Promise<Buffer>,
  ): Promise<Buffer> {
    const key = fragmentKey(tail);
    const cached = this.#fragmentCache.get(key);
    if (cached !== undefined) {
      this.#fragmentCache.delete(key);
      this.#fragmentCache.set(key, cached);
      return cached;
    }
    this.#assertExpansionBudget();
    const data = await decode();
    // The format decoder bounds each allocation. Account its exact output
    // before caching or yielding; declared tails are credited only once.
    const reserved = this.#fragmentReservations.get(key) ?? [];
    this.#fragmentReservations.delete(key);
    // Alias names are charged separately at admission, but only the union of
    // their actual decoded ranges can account for this physical block.
    const extents = reserved.map(({ offset, size }) => ({
      offset: Math.min(offset, data.length),
      size: Math.max(0, Math.min(size, data.length - offset)),
    }));
    const extra = unaccountedBytes(0, data.length, extents).bytes;
    this.#workBytes = Math.min(
      Number.MAX_SAFE_INTEGER,
      this.#workBytes + extra,
    );
    this.#assertExpansionBudget();
    this.#fragmentCache.set(key, data);
    if (this.#fragmentCache.size > FRAGMENT_CACHE_BLOCKS)
      this.#fragmentCache.delete(this.#fragmentCache.keys().next().value!);
    return data;
  }

  #assertExpansionBudget(): void {
    if (this.#workBytes > this.#budget)
      throw artifactReaderLimitFailure(
        "artifact_limits.expanded_bytes",
        this.#budget,
        "bytes",
        this.#workBytes,
        "capacity",
      );
  }

  provenance(): readonly [] {
    return [];
  }

  #assertOpen(signal?: AbortSignal): void {
    assertArtifactReadActive(signal);
    if (this.#lifecycle.closed)
      throw new ArtifactReaderFailure("unavailable", `${LABEL} reader closed`);
  }

  async #prepare(signal?: AbortSignal): Promise<void> {
    const { handle, initial } = await this.#source.read(signal);
    const size = initial.size;
    const parsed = await parseSquashfsImage(
      size,
      (offset, length) =>
        readArtifactFileBytes(FORMAT, handle, offset, length, size, signal),
      {
        checkpoint: async (yieldControl) => {
          if (yieldControl) await setImmediate();
          this.#assertOpen(signal);
        },
      },
    );
    if (!parsed.ok) throw parseFailure(parsed.error);
    await this.#source.read(signal);
    this.#assertOpen(signal);
    const image = parsed.value;
    // Admit the plaintext every regular-file name declares before the
    // inventory publishes an entry. Each name is charged, so one inode
    // reached by several hard links counts once per name.
    const budget = this.#expandedBytes ?? artifactExpansionBudgetBytes(size);
    let declaredBytes = 0;
    const fragmentRanges = new Map<string, Map<number, number>>();
    for (const inode of image.entries) {
      const { size: declared } = inode;
      if (inode.kind !== "file" || declared === null) continue;
      // The sum saturates at the exact-integer ceiling instead of overflowing.
      declaredBytes = Math.min(
        Number.MAX_SAFE_INTEGER,
        declaredBytes + declared,
      );
      const tail = inode.content?.fragment;
      if (tail !== undefined && tail !== null) {
        const key = fragmentKey(tail);
        let ranges = fragmentRanges.get(key);
        if (ranges === undefined) {
          ranges = new Map();
          fragmentRanges.set(key, ranges);
        }
        ranges.set(
          tail.dataOffset,
          Math.max(
            ranges.get(tail.dataOffset) ?? 0,
            tail.dataOffset + tail.size,
          ),
        );
      }
    }
    if (declaredBytes > budget)
      throw artifactReaderLimitFailure(
        "artifact_limits.expanded_bytes",
        budget,
        "bytes",
        declaredBytes,
        "capacity",
      );
    const fragmentReservations = new Map<string, FragmentExtent[]>();
    for (const [key, ranges] of fragmentRanges) {
      fragmentReservations.set(
        key,
        [...ranges].map(([offset, end]) => ({
          offset,
          size: end - offset,
        })),
      );
    }
    this.#image = image;
    this.#budget = budget;
    this.#workBytes = declaredBytes;
    this.#fragmentCache.clear();
    this.#fragmentReservations = fragmentReservations;
    this.#entries.clear();
    this.#omissions.length = 0;
    for (const inode of image.entries) {
      const omitted = OMITTED_KINDS[inode.kind];
      if (omitted !== undefined) {
        this.#omissions.push({ path: inode.path, kind: omitted });
        continue;
      }
      const entry = entryFor(inode);
      this.#entries.set(entry.adapterKey, entry);
    }
  }
}

const formatFailure = (
  detail: string,
  options?: ErrorOptions,
): ArtifactReaderFailure =>
  malformedArtifact(FORMAT, `${LABEL} is malformed: ${detail}`, options);

const parseFailure = (failure: SquashfsParseError): ArtifactReaderFailure => {
  switch (failure.kind) {
    case "limit": {
      const parserLimit = failure.failure.limit;
      return new ArtifactReaderFailure("limit", failure.message, {
        boundary: "capacity",
        cause: failure,
        parserLimit,
        fixedAllowance: {
          kind: "parser",
          name: `The ${parserLimit.name} allowance`,
          limit: parserLimit.maximum,
          unit:
            parserLimit.name === SQUASHFS_INODE_COUNT_LIMIT
              ? "inodes"
              : parserLimit.name === SQUASHFS_DIRECTORY_DEPTH_LIMIT
                ? "directories"
                : parserLimit.name === SQUASHFS_DATA_BLOCK_COUNT_LIMIT
                  ? "blocks"
                  : "bytes",
        },
      });
    }
    case "unsupported":
      return new ArtifactReaderFailure("unavailable", failure.message, {
        cause: failure,
      });
    case "truncated":
      return truncatedArtifact(
        FORMAT,
        `${LABEL} is truncated: ${failure.message}`,
        {
          cause: failure,
        },
      );
    case "malformed":
      return formatFailure(failure.message, { cause: failure });
  }
};

/** The returned entry, without the reader's private block map. */
const publicEntry = ({
  inode: _inode,
  ...entry
}: SquashfsArtifactEntry): ArtifactEntry => entry;

const entryFor = (inode: SquashfsEntry): SquashfsArtifactEntry => {
  const content = inode.content;
  const kind =
    inode.kind === "directory" || inode.kind === "symlink"
      ? inode.kind
      : "file";
  return {
    path: inode.path,
    kind,
    ...(inode.symlink === null
      ? {}
      : { linkTarget: observedSymlinkTarget(inode.symlink) }),
    declaredSize: kind === "file" ? inode.size : null,
    compressedSize: null,
    executable: kind === "file" ? (inode.mode & 0o111) !== 0 : null,
    encrypted: false,
    byteOffset: null,
    declaredIntegrity: null,
    unpacked: false,
    limitations:
      inode.storedPathHex === null
        ? []
        : [
            `SquashFS path is not UTF-8; names that are not UTF-8 are shown as Latin-1; stored path bytes (hex): ${inode.storedPathHex}.`,
          ],
    // Keyed by stored bytes so names sharing a display spelling stay distinct.
    // Shared extraction preflight refuses colliding paths before any writes;
    // callers can select either occurrence by its inventory identity.
    adapterKey:
      inode.storedPathHex === null
        ? `squashfs:inode:${String(inode.inode)}:path:${inode.path}`
        : `squashfs:inode:${String(inode.inode)}:bytes:${inode.storedPathHex}`,
    formatMetadata: {
      kind: "squashfs-entry",
      inode: inode.inode,
      inode_type: inode.typeCode,
      mode: inode.mode,
      uid: inode.uid,
      gid: inode.gid,
      mtime: inode.mtime,
      link_count: inode.linkCount,
      data_block_count: content?.blockWords.length ?? 0,
      sparse_block_count: content?.sparseBlockCount ?? 0,
      fragment_tail_bytes: content?.fragment?.size ?? 0,
      ...(inode.storedPathHex === null
        ? {}
        : { stored_path_hex: inode.storedPathHex }),
    },
    sourcePath: inode.path,
    inode,
  };
};

const toMetadata = (image: SquashfsImage): SquashfsImageMetadata => {
  const block = image.superblock;
  return {
    kind: "squashfs-image",
    magic: "hsqs",
    version: "4.0",
    compressor: block.compressor,
    compressor_id: block.compressorId,
    block_size: block.blockSize,
    flags: block.flags,
    flag_names: [...block.flagNames],
    unknown_flags: block.unknownFlags,
    inode_count: block.inodeCount,
    fragment_count: block.fragmentCount,
    id_count: block.idCount,
    bytes_used: block.bytesUsed,
    mkfs_time: block.mkfsTime,
    inode_table_start: block.inodeTableStart,
    directory_table_start: block.directoryTableStart,
    fragment_table_start: block.fragmentTableStart,
    id_table_start: block.idTableStart,
    export_table_start: block.exportTableStart,
    xattr_table_start: block.xattrTableStart,
    inventory: image.inventory,
    file_count: image.fileCount,
    directory_count: image.directoryCount,
    symlink_count: image.symlinkCount,
    special_count: image.specialCount,
  };
};
