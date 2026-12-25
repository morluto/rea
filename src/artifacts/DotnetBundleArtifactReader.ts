import {
  artifactFileByteSource,
  createExactArtifactRead,
} from "./ArtifactFileRange.js";
import {
  PaddingByteCounts,
  scanArtifactPadding,
} from "./ArtifactPaddingScan.js";
import { isAborted } from "../domain/analysisErrorCore.js";
import { addAbortListener } from "node:events";
import { Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";
import {
  DEFAULT_DOTNET_BUNDLE_READER_LIMITS,
  type DotnetBundleReaderLimits,
} from "../domain/artifactReaderLimits.js";

import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactResourceScope,
  ArtifactReaderFailure,
  malformedArtifact,
  assertProducedEntry,
  copyArtifactEntry,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactTraversalOptions,
  readArtifactFileChunks,
  abortIfNeeded,
  ArtifactFileSource,
  unsupportedArtifact,
} from "../resources/index.js";
import { ArtifactPreparation } from "./ArtifactPreparation.js";
import { readerCoverageFromLimitations } from "./ArtifactTraversalObservation.js";
import type { DotnetBundleAdmission } from "./dotnet/DotnetBundleAdmission.js";
import {
  findDotnetBundleHeader,
  readDotnetBundle,
  type DotnetBundle,
  type DotnetBundleFile,
} from "./dotnet/DotnetBundle.js";
import { splitArtifactReaderAdmission } from "./ArtifactReaderAdmission.js";

export class DotnetBundleArtifactReader implements ArtifactReader {
  readonly format = "dotnet-bundle" as const;
  readonly #source: ArtifactFileSource;
  readonly #scope = new ArtifactResourceScope();
  #admission: DotnetBundleAdmission | undefined;
  readonly #preparation = new ArtifactPreparation(
    (signal) => this.#prepare(signal),
    (signal) => this.#assertOpen(signal),
  );
  #closed = false;
  #coverageLimitations: readonly string[] = [];
  readonly #entries = new Map<
    string,
    { entry: ArtifactEntry; file: DotnetBundleFile }
  >();
  readonly #streams = new Set<Readable>();

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor | DotnetBundleAdmission,
    private readonly limits: DotnetBundleReaderLimits = DEFAULT_DOTNET_BUNDLE_READER_LIMITS,
  ) {
    const { source, format } = splitArtifactReaderAdmission(admitted);
    this.#admission = format;
    this.#source = new ArtifactFileSource(path, ".NET bundle", source);
  }

  async prepareContainer(
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#scope.run(async () => {
      this.#assertOpen(signal);
      await this.#source.bindSelectedPathSha256(expectedSha256, signal);
    });
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    await this.#scope.run(async () => {
      this.#assertOpen(signal);
      await this.#source.readSelectedPath(signal);
      await this.#preparation.run(signal);
    });
    this.#assertOpen(signal);
    for (const { entry } of this.#entries.values()) {
      this.#assertOpen(signal);
      yield copyArtifactEntry(entry);
    }
    await this.#source.readSelectedPath(signal);
    this.#assertOpen(signal);
    options?.onCoverage?.(
      readerCoverageFromLimitations([...this.#coverageLimitations]),
    );
  }

  async #prepare(signal?: AbortSignal): Promise<void> {
    const source = await this.#source.readSelectedPath(signal);
    const bytes = artifactFileByteSource(
      source.handle,
      source.initial.size,
      signal,
    );
    const header =
      this.#admission?.headerOffset ??
      (await findDotnetBundleHeader(bytes, signal));
    if (header === undefined)
      throw unsupportedArtifact(
        "dotnet-bundle",
        "Selected file has no .NET bundle header",
      );
    const bundle = await readDotnetBundle(bytes, header, signal, this.limits);
    this.#assertOpen(signal);
    const limitations: string[] = [];
    if (bundle.interiorGaps.length > 0) {
      const counts = new PaddingByteCounts();
      await scanArtifactPadding({
        ranges: bundle.interiorGaps.map(({ offset, size }) => ({
          offset,
          length: size,
          counts,
        })),
        budget: bundle.headerOffset,
        read: createExactArtifactRead(
          this.format,
          source.handle,
          bundle.headerOffset,
          signal,
        ),
        assertOpen: () => this.#assertOpen(signal),
      });
      if (counts.firstNonzero !== undefined)
        limitations.push(
          `${String(counts.nonzeroBytes)} nonzero byte(s) between .NET bundle members or before the manifest, the first at offset ${String(counts.firstNonzero)}, were not exposed as entries.`,
        );
    }
    await this.#source.readSelectedPath(signal);
    this.#assertOpen(signal);
    const trailingBytes = source.initial.size - bundle.manifestEnd;
    if (trailingBytes > 0)
      limitations.push(
        `${String(trailingBytes)} byte(s) follow the .NET bundle manifest at offset ${String(bundle.manifestEnd)} and were not examined.`,
      );
    this.#coverageLimitations = limitations;
    this.#indexEntries(bundle);
    this.#admission = undefined;
  }

  #indexEntries(bundle: DotnetBundle): void {
    for (const [index, file] of bundle.files.entries()) {
      const entry: ArtifactEntry = {
        path: file.path,
        kind: "file",
        declaredSize: file.size,
        compressedSize: file.compressedSize || null,
        byteOffset: file.offset,
        byteLength: file.storedSize,
        executable: false,
        encrypted: false,
        declaredIntegrity: null,
        unpacked: false,
        adapterKey: String(index),
        formatMetadata: {
          kind: "dotnet-bundle-entry",
          major_version: bundle.majorVersion,
          minor_version: bundle.minorVersion,
          file_type: file.fileType,
        },
        limitations: [
          ".NET bundle file types are declarations, not proof of assembly validity or executable authority.",
          ...(file.fileType > 5
            ? [
                `Unknown .NET bundle file type ${file.fileType}; bytes are retained without interpreting the type.`,
              ]
            : []),
        ],
      };
      this.#entries.set(entry.adapterKey, { entry, file });
    }
  }

  async open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    return this.#scope.run(async () => {
      this.#assertOpen(signal);
      const source = await this.#source.readSelectedPath(signal);
      this.#assertOpen(signal);
      const selected = this.#entries.get(entry.adapterKey);
      assertProducedEntry(
        entry,
        selected?.entry,
        "Selected .NET bundle entry differs from its observed manifest",
      );
      let inputStream: Readable | undefined;
      let decodedStream: Readable | undefined;
      let finalizing = false;
      let subscription: Disposable | undefined;
      const onFailure = (cause: unknown): void => {
        stream.destroy(
          this.#memberFailure(selected.file, decodedStream?.errored ?? cause),
        );
      };
      const observeSource = (input: Readable, decoded: Readable): void => {
        inputStream = input;
        decodedStream = decoded;
        input.on("error", onFailure);
        if (decoded !== input) decoded.on("error", onFailure);
        subscription?.[Symbol.dispose]();
        subscription = signal && addAbortListener(signal, onAbort);
        if (isAborted(signal)) onAbort();
      };
      const stream = Readable.from(
        this.#readMember(
          source,
          selected.file,
          {
            source: observeSource,
            failure: onFailure,
            finalizing: () => {
              finalizing = true;
            },
          },
          signal,
        ),
        { objectMode: false },
      );
      const onAbort = (): void => {
        if (stream.destroyed || finalizing) return;
        if (inputStream !== undefined && !inputStream.destroyed) return;
        onFailure(
          inputStream?.errored ??
            new ArtifactReaderFailure(
              "cancelled",
              ".NET bundle read cancelled",
              {
                cause: signal?.reason,
              },
            ),
        );
      };
      stream.on("error", () => undefined);
      this.#streams.add(stream);
      stream.once("close", () => {
        this.#streams.delete(stream);
        subscription?.[Symbol.dispose]();
        inputStream?.removeListener("error", onFailure);
        if (decodedStream !== inputStream)
          decodedStream?.removeListener("error", onFailure);
      });
      subscription = signal && addAbortListener(signal, onAbort);
      if (isAborted(signal)) onAbort();
      return stream;
    });
  }

  provenance() {
    return [];
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const stream of this.#streams) stream.destroy();
    await this.#scope.close();
    await Promise.all(
      [...this.#streams].map((stream) =>
        finished(stream).catch(() => undefined),
      ),
    );
    await this.#source.close();
    this.#entries.clear();
    this.#coverageLimitations = [];
    this.#admission = undefined;
    this.#preparation.clear();
  }

  #assertOpen(signal?: AbortSignal): void {
    abortIfNeeded(signal);
    if (this.#closed)
      throw new ArtifactReaderFailure(
        "unavailable",
        ".NET bundle reader is closed",
      );
  }

  async *#readMember(
    source: StableRegularFileDescriptor,
    file: DotnetBundleFile,
    lifecycle: {
      source(input: Readable, decoded: Readable): void;
      failure(cause: unknown): void;
      finalizing(): void;
    },
    signal?: AbortSignal,
  ): AsyncGenerator<Buffer> {
    const storedBytes = file.storedSize;
    const input =
      storedBytes === 0
        ? Readable.from([])
        : readArtifactFileChunks(source.handle, {
            start: file.offset,
            end: file.offset + storedBytes - 1,
            signal,
          });
    const inflater = file.compressedSize === 0 ? undefined : createInflateRaw();
    const decoded = inflater ?? input;
    lifecycle.source(input, decoded);
    const pumping =
      inflater === undefined ? undefined : pipeline(input, inflater);
    void pumping?.catch(() => undefined);
    let bytes = 0;
    try {
      for await (const raw of decoded) {
        try {
          abortIfNeeded(signal);
          const chunk: Buffer = raw;
          bytes += chunk.length;
          if (bytes > file.size)
            throw new ArtifactReaderFailure(
              "limit",
              `.NET bundle entry expands beyond its declared size: ${file.path}`,
            );
          yield chunk;
        } catch (cause) {
          lifecycle.failure(cause);
          throw cause;
        }
      }
      lifecycle.finalizing();
      await pumping;
      await this.#source.readSelectedPath(signal);
      abortIfNeeded(signal);
      if (
        bytes !== file.size ||
        (inflater !== undefined && inflater.bytesWritten !== storedBytes)
      )
        throw malformedArtifact(
          "dotnet-bundle",
          `.NET bundle member length or compressed extent does not match its declaration: ${file.path}`,
        );
    } catch (cause) {
      const failure = this.#memberFailure(file, cause);
      lifecycle.failure(failure);
      throw failure;
    } finally {
      input.destroy();
      decoded.destroy();
      await pumping?.catch(() => undefined);
    }
  }

  #memberFailure(
    file: DotnetBundleFile,
    cause: unknown,
  ): ArtifactReaderFailure {
    if (cause instanceof ArtifactReaderFailure) return cause;
    const malformedCompression =
      file.compressedSize !== 0 &&
      cause instanceof Error &&
      "code" in cause &&
      ["Z_DATA_ERROR", "Z_BUF_ERROR"].includes(String(cause.code));
    const message = `Could not read .NET bundle member: ${file.path}`;
    return malformedCompression
      ? malformedArtifact("dotnet-bundle", message, { cause })
      : new ArtifactReaderFailure("io", message, { cause });
  }
}
