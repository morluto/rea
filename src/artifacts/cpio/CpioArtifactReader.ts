import {
  DEFAULT_CPIO_READER_LIMITS,
  type CpioReaderLimits,
} from "../../domain/artifactReaderLimits.js";
import type { FileHandle } from "node:fs/promises";
import type { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { artifactExpansionBudgetBytes } from "../../domain/artifactExpansionBudget.js";
import { Budget } from "../../domain/budget.js";
import type { CpioMetadata } from "../../domain/formatMetadata/packageAndGameMetadata.js";
import type { ArtifactFormatMetadata } from "../../domain/artifactFormatMetadata.js";
import type { StableRegularFileDescriptor } from "../../filesystem/RegularFile.js";
import {
  ArtifactFileSource,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  artifactReaderLimitFailure,
  assertArtifactReadActive,
  assertProducedEntry,
  copyArtifactEntry,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactReaderTraversal,
  type ArtifactTraversalOmission,
  type ArtifactTraversalOptions,
} from "../../resources/index.js";
import { ArtifactPreparation } from "../ArtifactPreparation.js";
import { readArtifactFileBytes } from "../ArtifactFileRange.js";
import { CarrierStreamEnded, GzipCarrierStream } from "../CarrierByteStream.js";
import { OwnedAsyncArtifactStreams } from "../OwnedAsyncArtifactStreams.js";
import { walkCpio, type CpioMember, type CpioSegment } from "./CpioWalk.js";

const CHUNK_BYTES = 64 * 1024;

type CpioEntry = ArtifactEntry & {
  readonly formatMetadata: Extract<
    ArtifactFormatMetadata,
    { kind: "cpio-entry" }
  >;
};

interface CpioEntryState {
  readonly entry: CpioEntry;
  readonly member: CpioMember;
}

interface PreparedCpio {
  readonly entries: ReadonlyMap<string, CpioEntryState>;
  readonly segments: readonly CpioSegment[];
  readonly omissions: readonly ArtifactTraversalOmission[];
  readonly coverage: ArtifactReaderTraversal;
  readonly metadata: CpioMetadata;
}

/**
 * cpio archives in the newc, crc and odc dialects, stored or gzip-compressed,
 * including the concatenated segments of a Linux initramfs. Preparation walks
 * every header once. Stored members are carrier ranges. Members of a gzip
 * segment are read by decompressing that segment forward from its start; an
 * idle decompression is kept so members opened in archive order cost one
 * pass. Every decompressed byte and every stored member read is charged to
 * the plaintext-work allowance.
 */
export class CpioArtifactReader implements ArtifactReader {
  readonly format = "cpio" as const;
  readonly #scope = new ArtifactResourceScope();
  readonly #streams = new OwnedAsyncArtifactStreams(
    this.#scope,
    "cpio",
    CHUNK_BYTES,
  );
  readonly #source: ArtifactFileSource;
  readonly #preparation = new ArtifactPreparation();
  readonly #expandedBytes: number | undefined;
  #prepared: PreparedCpio | undefined;
  /** Plaintext bytes allowed across gzip decompression and stored member reads. */
  #inflation = new Budget(0);
  /** An idle gzip decompression positioned after the last member it served. */
  #idle:
    | { readonly segment: number; readonly stream: GzipCarrierStream }
    | undefined;
  #closing = false;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytes?: number,
    private readonly limits: CpioReaderLimits = DEFAULT_CPIO_READER_LIMITS,
  ) {
    this.#source = new ArtifactFileSource(path, "cpio archive", admitted);
    this.#expandedBytes = expandedBytes;
  }

  formatMetadata(): CpioMetadata | undefined {
    const metadata = this.#prepared?.metadata;
    return metadata === undefined
      ? undefined
      : {
          ...metadata,
          segments: metadata.segments.map((segment) => ({
            ...segment,
            dialects: [...segment.dialects],
          })),
        };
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
      if (this.#prepared !== undefined) await this.#source.read(signal);
      await this.#preparation.run(
        signal,
        () => this.#prepare(signal),
        () => this.#assertOpen(signal),
      );
    });
    this.#assertOpen(signal);
    const prepared = this.#prepared!;
    for (const omission of prepared.omissions)
      options?.onOmission?.({ ...omission });
    options?.onCoverage?.({
      ...prepared.coverage,
      limitations: [...prepared.coverage.limitations],
    });
    let index = 0;
    for (const { entry } of prepared.entries.values()) {
      if (index++ % 256 === 0) await setImmediate();
      this.#assertOpen(signal);
      yield copyArtifactEntry(entry);
    }
    this.#assertOpen(signal);
  }

  async open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    return this.#scope.run(async () => {
      this.#assertOpen(signal);
      const state = this.#prepared?.entries.get(entry.adapterKey);
      assertProducedEntry(
        entry,
        state?.entry,
        "cpio entry does not match its owning inventory",
      );
      if (state.member.kind !== "file")
        throw new ArtifactReaderFailure(
          "path",
          "cpio entry is not a regular file",
        );
      const segment = this.#prepared!.segments[state.member.segment]!;
      const { handle, initial } = await this.#source.read(signal);
      this.#assertOpen(signal);
      return this.#streams.open(signal, (active) =>
        segment.compression === "gzip"
          ? this.#gzipChunks(
              handle,
              initial.size,
              segment,
              state.member,
              active,
            )
          : this.#storedChunks(
              handle,
              initial.size,
              segment.offset + state.member.dataOffset,
              state.member.size,
              active,
            ),
      );
    });
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#streams.close();
    this.#idle?.stream.close();
    this.#idle = undefined;
    await this.#scope.close();
    await this.#source.close();
    this.#prepared = undefined;
    this.#preparation.clear();
  }

  provenance(): readonly [] {
    return [];
  }

  #assertOpen(signal?: AbortSignal): void {
    assertArtifactReadActive(signal);
    if (this.#closing)
      throw new ArtifactReaderFailure("unavailable", "cpio reader is closed");
  }

  /** Charge plaintext bytes to the archive expansion allowance. */
  #charge = (bytes: number): void => {
    const budget = this.#inflation;
    budget.charge(bytes, () =>
      artifactReaderLimitFailure(
        "artifact_limits.expanded_bytes",
        budget.maximum,
        "bytes",
        undefined,
        "memory",
      ),
    );
  };

  async #prepare(signal?: AbortSignal): Promise<void> {
    const { handle, initial } = await this.#source.read(signal);
    this.#inflation = new Budget(
      this.#expandedBytes ?? artifactExpansionBudgetBytes(initial.size),
    );
    const walk = await walkCpio(
      handle,
      initial.size,
      this.#charge,
      signal,
      this.limits,
    );
    const entries = new Map<string, CpioEntryState>();
    walk.members.forEach((member, index) => {
      const adapterKey = `cpio-entry:${String(index)}`;
      const segment = walk.segments[member.segment]!;
      entries.set(adapterKey, {
        member,
        entry: {
          path: member.path,
          ...(member.path === member.sourcePath
            ? {}
            : { sourcePath: member.sourcePath }),
          kind: member.kind,
          ...(member.linkTarget === undefined
            ? {}
            : { linkTarget: member.linkTarget }),
          declaredSize: member.kind === "file" ? member.size : null,
          compressedSize: null,
          executable: member.kind === "file" && (member.mode & 0o111) !== 0,
          encrypted: false,
          // Gzip segment offsets are decompressed-stream positions, not file bytes.
          byteOffset:
            segment.compression === "none" && member.kind === "file"
              ? segment.offset + member.dataOffset
              : null,
          declaredIntegrity: null,
          unpacked: false,
          limitations: [...member.limitations],
          adapterKey,
          formatMetadata: {
            kind: "cpio-entry",
            segment: member.segment,
            dialect: member.dialect,
            header_offset: member.headerOffset,
            data_offset: member.dataOffset,
            inode: member.inode,
            mode: member.mode,
            uid: member.uid,
            gid: member.gid,
            nlink: member.nlink,
            mtime: member.mtime,
            declared_checksum: member.declaredChecksum,
            computed_checksum: member.computedChecksum,
          },
        },
      });
    });
    await this.#source.read(signal);
    this.#assertOpen(signal);
    this.#prepared = {
      entries,
      segments: walk.segments,
      omissions: walk.omissions,
      coverage: {
        status: walk.complete ? "complete" : "unknown",
        limitations: [...walk.limitations],
      },
      metadata: {
        kind: "cpio",
        segments: walk.segments.map((segment) => ({
          offset: segment.offset,
          compression: segment.compression,
          dialects: [...segment.dialects],
          archives: segment.archives,
          member_count: segment.memberCount,
          stream_bytes: segment.streamBytes,
          end_state: segment.endState,
          end_offset: segment.endOffset,
        })),
        member_count: walk.members.length,
        trailing_nonzero_bytes: walk.trailingNonZeroBytes,
        checksum_mismatches: walk.checksumMismatches,
      },
    };
  }

  async *#storedChunks(
    handle: FileHandle,
    size: number,
    start: number,
    length: number,
    signal: AbortSignal,
  ): AsyncGenerator<Buffer> {
    const end = start + length;
    let chunks = 0;
    for (let position = start; position < end;) {
      if (chunks++ % 64 === 63) await setImmediate();
      this.#assertOpen(signal);
      const toRead = Math.min(CHUNK_BYTES, end - position);
      this.#charge(toRead);
      const chunk = await readArtifactFileBytes(
        "cpio",
        handle,
        position,
        toRead,
        size,
        signal,
      );
      position += chunk.length;
      yield chunk;
    }
    await this.#source.read(signal);
  }

  async *#gzipChunks(
    handle: FileHandle,
    size: number,
    segment: CpioSegment,
    member: CpioMember,
    signal: AbortSignal,
  ): AsyncGenerator<Buffer> {
    const idle = this.#idle;
    let stream: GzipCarrierStream;
    if (
      idle !== undefined &&
      idle.segment === member.segment &&
      idle.stream.position <= member.dataOffset
    ) {
      this.#idle = undefined;
      stream = idle.stream;
    } else
      stream = new GzipCarrierStream(handle, size, this.#charge, {
        format: "cpio",
        start: segment.offset,
      });
    let finished = false;
    try {
      try {
        await stream.skip(member.dataOffset - stream.position, signal);
        if (stream.position !== member.dataOffset) throw endedEarly(member);
        let remaining = member.size;
        for (let chunks = 0; remaining > 0; chunks++) {
          if (chunks % 64 === 63) await setImmediate();
          this.#assertOpen(signal);
          const chunk = await stream.read(
            Math.min(CHUNK_BYTES, remaining),
            signal,
          );
          if (chunk.length === 0) throw endedEarly(member);
          remaining -= chunk.length;
          yield chunk;
        }
      } catch (cause: unknown) {
        if (cause instanceof CarrierStreamEnded)
          throw new ArtifactReaderFailure("integrity", cause.message, {
            integrityCheck: "declared-size",
            cause,
          });
        throw cause;
      }
      await this.#source.read(signal);
      finished = true;
    } finally {
      if (finished && !this.#closing) {
        this.#idle?.stream.close();
        this.#idle = { segment: member.segment, stream };
      } else stream.close();
    }
  }
}

const endedEarly = (member: CpioMember): ArtifactReaderFailure =>
  new ArtifactReaderFailure(
    "integrity",
    `cpio entry ended early: ${member.path}`,
    { integrityCheck: "declared-size" },
  );
