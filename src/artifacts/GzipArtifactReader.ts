import type { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { basename } from "node:path";
import type { FileHandle } from "node:fs/promises";

import { readUint16At } from "../domain/binaryContainer.js";
import type { ArtifactCommand } from "../domain/artifactGraph.js";
import { hasGzipHeader } from "../domain/tarFormat.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  ArtifactExpansionBudget,
  ArtifactFileSource,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  artifactFormatFailure,
  artifactReadCancelledBy,
  assertArtifactReadActive,
  assertProducedEntry,
  copyArtifactEntry,
  normalizeArtifactPath,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactTraversalOptions,
} from "../resources/index.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import { ArtifactPreparation } from "./ArtifactPreparation.js";
import { OwnedAsyncArtifactStreams } from "./OwnedAsyncArtifactStreams.js";
import {
  GzipTarStream,
  TarStreamEnded,
  type TrailingCarrierBytes,
} from "./tar/TarByteStream.js";

const MAX_GZIP_FNAME_BYTES = 4_096;
const CHUNK_BYTES = 64 * 1024;

const normalizeSafeGzipFilename = (name: string): string | null => {
  if (name.includes("/") || name.includes("\\") || /^[A-Za-z]:/u.test(name)) {
    return null;
  }
  try {
    return normalizeArtifactPath(name);
  } catch {
    return null;
  }
};

const deriveFallbackFilename = (fallbackPath: string): string => {
  const base = basename(fallbackPath);
  if (base.toLowerCase().endsWith(".gz")) {
    const stem = base.slice(0, -3);
    return normalizeSafeGzipFilename(stem) ?? "decompressed_payload";
  }
  const unpacked =
    base.length > 0 && base !== "." && base !== ".." ? `${base}.unpacked` : "";
  return normalizeSafeGzipFilename(unpacked) ?? "decompressed_payload";
};

const resolveGzipOriginalFilename = async (
  handle: FileHandle,
  size: number,
  fallbackPath: string,
  signal?: AbortSignal,
): Promise<{
  readonly path: string;
  readonly sourcePath?: string;
  readonly limitations: readonly string[];
}> => {
  const fallback = deriveFallbackFilename(fallbackPath);
  if (size < 10) {
    return { path: fallback, limitations: [] };
  }
  const prefix = await readArtifactFileBytes(
    "gzip",
    handle,
    0,
    Math.min(512, size),
    size,
    signal,
  );
  if (!hasGzipHeader(prefix)) {
    return { path: fallback, limitations: [] };
  }
  const flags = prefix[3] ?? 0;
  if ((flags & 0x08) === 0) {
    return { path: fallback, limitations: [] };
  }

  let fnameOffset = 10;
  if ((flags & 0x04) !== 0) {
    if (prefix.length < 12) {
      return {
        path: fallback,
        limitations: [
          "GZIP FEXTRA header is truncated before FNAME; substituted carrier-derived filename.",
        ],
      };
    }
    const xlen = readUint16At(prefix, 10, true);
    fnameOffset = 12 + xlen;
  }

  if (fnameOffset >= size) {
    return {
      path: fallback,
      limitations: [
        "GZIP FNAME offset exceeds archive size; substituted carrier-derived filename.",
      ],
    };
  }

  let fnameSlice: Buffer;
  const nullInPrefix =
    fnameOffset < prefix.length ? prefix.indexOf(0, fnameOffset) : -1;
  if (nullInPrefix >= fnameOffset) {
    fnameSlice = prefix.subarray(fnameOffset, nullInPrefix + 1);
  } else {
    const readLen = Math.min(MAX_GZIP_FNAME_BYTES, size - fnameOffset);
    fnameSlice = await readArtifactFileBytes(
      "gzip",
      handle,
      fnameOffset,
      readLen,
      size,
      signal,
    );
  }

  const nullByte = fnameSlice.indexOf(0);
  if (nullByte === -1) {
    return {
      path: fallback,
      limitations: [
        "GZIP FNAME header is unterminated or exceeds bound; substituted carrier-derived filename.",
      ],
    };
  }

  const name = fnameSlice.subarray(0, nullByte).toString("latin1");
  const normalizedName = normalizeSafeGzipFilename(name);
  if (normalizedName === null) {
    return {
      path: fallback,
      sourcePath: name,
      limitations: [
        "GZIP FNAME header contains an unsafe or empty path; substituted carrier-derived filename.",
      ],
    };
  }

  return {
    path: normalizedName,
    ...(normalizedName !== name ? { sourcePath: name } : {}),
    limitations: [],
  };
};

const trailingCarrierLimitations = (
  tail: TrailingCarrierBytes,
): readonly string[] =>
  tail.nonZeroBytes > 0
    ? [
        `${String(tail.nonZeroBytes)} non-zero byte(s) follow the gzip stream at file offset ${String(tail.offset)}; they were not inventoried.`,
      ]
    : [];

const gzipStreamFailure = (
  cause: unknown,
  signal?: AbortSignal,
): ArtifactReaderFailure => {
  if (cause instanceof ArtifactReaderFailure) return cause;
  if (cause instanceof TarStreamEnded) {
    return artifactFormatFailure(cause.failure, { cause });
  }
  if (artifactReadCancelledBy(cause, signal) || signal?.aborted === true) {
    return new ArtifactReaderFailure(
      "cancelled",
      "GZIP member read cancelled",
      {
        cause: signal?.reason ?? cause,
      },
    );
  }
  return new ArtifactReaderFailure(
    "io",
    `GZIP carrier read error: ${errorMessage(cause)}`,
    { cause },
  );
};

export class GzipArtifactReader implements ArtifactReader {
  readonly format = "gzip" as const;
  readonly #scope = new ArtifactResourceScope();
  readonly #streams = new OwnedAsyncArtifactStreams(
    this.#scope,
    "gzip",
    CHUNK_BYTES,
  );
  readonly #source: ArtifactFileSource;
  readonly #preparation = new ArtifactPreparation(
    (signal) => this.#prepare(signal),
    (signal) => this.#assertOpen(signal),
  );
  readonly #expandedBytes: number | undefined;
  readonly #selectedPath: string | undefined;
  #cachedEntry: ArtifactEntry | undefined;
  #observedTail: TrailingCarrierBytes | undefined;
  #closing = false;

  constructor(
    readonly path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytes?: number,
    selectedPath?: string,
  ) {
    this.#source = new ArtifactFileSource(path, "gzip archive", admitted);
    this.#expandedBytes = expandedBytes;
    this.#selectedPath = selectedPath;
  }

  provenance(): readonly ArtifactCommand[] {
    return [];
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
      if (this.#cachedEntry !== undefined) await this.#source.read(signal);
      await this.#preparation.run(signal);
    });
    this.#assertOpen(signal);
    const current = this.#cachedEntry!;
    yield copyArtifactEntry(current);
    this.#assertOpen(signal);
    const tail = await this.#scope.run(() => this.#inspectTail(signal));
    this.#assertOpen(signal);
    const tailLimitations = trailingCarrierLimitations(tail);
    options?.onCoverage?.({
      status: tailLimitations.length === 0 ? "complete" : "unknown",
      limitations: [...current.limitations, ...tailLimitations],
    });
  }

  async open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    return this.#scope.run(async () => {
      this.#assertOpen(signal);
      assertProducedEntry(
        entry,
        this.#cachedEntry,
        "GZIP entry does not match its owning inventory",
      );
      const { handle, initial } = await this.#source.read(signal);
      this.#assertOpen(signal);
      const budget = ArtifactExpansionBudget.forArtifact(
        initial.size,
        this.#expandedBytes,
        "memory",
      );
      return this.#streams.open(signal, (active) =>
        this.#decompressChunks(handle, initial.size, budget, active),
      );
    });
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#streams.close();
    await this.#scope.close();
    await this.#source.close();
    this.#cachedEntry = undefined;
    this.#observedTail = undefined;
    this.#preparation.clear();
  }

  #assertOpen(signal?: AbortSignal): void {
    assertArtifactReadActive(signal);
    if (this.#closing) {
      throw new ArtifactReaderFailure("unavailable", "GZIP reader is closed");
    }
  }

  async #prepare(signal?: AbortSignal): Promise<void> {
    const { handle, initial } = await this.#source.read(signal);
    const {
      path: innerName,
      sourcePath,
      limitations,
    } = await resolveGzipOriginalFilename(
      handle,
      initial.size,
      this.#selectedPath ?? this.path,
      signal,
    );
    await this.#source.read(signal);
    this.#assertOpen(signal);
    this.#cachedEntry = {
      path: innerName,
      ...(sourcePath !== undefined ? { sourcePath } : {}),
      kind: "file",
      declaredSize: null,
      compressedSize: initial.size,
      executable: false,
      encrypted: false,
      byteOffset: null,
      declaredIntegrity: null,
      unpacked: false,
      limitations,
      adapterKey: this.path,
    };
  }

  #createMemberStream(
    handle: Pick<FileHandle, "read">,
    size: number,
    budget: ArtifactExpansionBudget,
  ): GzipTarStream {
    return new GzipTarStream(
      handle,
      size,
      (bytes) => {
        const refusal = budget.charge(bytes, "lower-bound");
        if (refusal !== undefined) throw refusal;
      },
      "gzip",
    );
  }

  async #inspectTail(signal?: AbortSignal): Promise<TrailingCarrierBytes> {
    if (this.#observedTail !== undefined) return this.#observedTail;
    const { handle, initial } = await this.#source.read(signal);
    this.#assertOpen(signal);
    const budget = ArtifactExpansionBudget.forArtifact(
      initial.size,
      this.#expandedBytes,
      "memory",
    );
    const stream = this.#createMemberStream(handle, initial.size, budget);
    try {
      for (let chunks = 0; ; chunks += 1) {
        if (chunks % 64 === 63) await setImmediate();
        this.#assertOpen(signal);
        const skipped = await stream.skip(CHUNK_BYTES, signal);
        if (skipped === 0) break;
      }
      const tail = await stream.trailingCarrierNonZero(signal);
      await this.#source.read(signal);
      this.#assertOpen(signal);
      this.#observedTail = tail;
      return tail;
    } catch (cause: unknown) {
      throw gzipStreamFailure(cause, signal);
    } finally {
      stream.close();
    }
  }

  async *#decompressChunks(
    handle: Pick<FileHandle, "read">,
    size: number,
    budget: ArtifactExpansionBudget,
    signal: AbortSignal,
  ): AsyncGenerator<Buffer> {
    const stream = this.#createMemberStream(handle, size, budget);
    try {
      for (let chunks = 0; ; chunks += 1) {
        if (chunks % 64 === 63) await setImmediate();
        this.#assertOpen(signal);
        const chunk = await stream.read(CHUNK_BYTES, signal);
        if (chunk.length === 0) break;
        yield chunk;
      }
      const tail = await stream.trailingCarrierNonZero(signal);
      await this.#source.read(signal);
      this.#assertOpen(signal);
      this.#observedTail = tail;
    } catch (cause: unknown) {
      throw gzipStreamFailure(cause, signal);
    } finally {
      stream.close();
    }
  }
}
