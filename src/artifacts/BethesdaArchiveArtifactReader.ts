import type { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { createInflate } from "node:zlib";
import { pipeline } from "node:stream/promises";

import { parseBethesdaArchive } from "../domain/bethesdaArchive.js";
import {
  BETHESDA_ARCHIVE_FORMAT,
  BETHESDA_FILE_COUNT_LIMIT,
  BETHESDA_TABLE_BYTES_LIMIT,
  type BethesdaArchiveEntry,
  type BethesdaArchiveLayout,
  type BethesdaArchiveLimits,
} from "../domain/bethesdaArchiveLayout.js";
import { isAborted } from "../domain/analysisErrorCore.js";
import type {
  BethesdaArchiveEntryMetadata,
  BethesdaArchiveMetadata,
} from "../domain/formatMetadata/bethesdaArchiveMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { readFileHandleChunks } from "../filesystem/readFileHandleChunks.js";
import {
  ArtifactEntryContentUnavailable,
  type ArtifactEntry,
  ArtifactReaderFailure,
  malformedArtifact,
} from "../resources/index.js";
import { admitRepeatedStoredRanges } from "./artifactExpansionAdmission.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  decodedArtifactMemberSource,
  type ArtifactMemberLifecycle,
  type DecodedMemberReadState,
} from "./OwnedArtifactStream.js";
import {
  PositionalArtifactReader,
  positionalParseFailure,
  type PositionalArtifactEntries,
  type PositionalParserAllowance,
} from "./PositionalArtifactReader.js";

type BethesdaReaderEntry = ArtifactEntry & {
  readonly byteOffset: number;
  readonly formatMetadata: BethesdaArchiveEntryMetadata;
};

export class BethesdaArchiveArtifactReader extends PositionalArtifactReader<
  BethesdaArchiveMetadata,
  BethesdaReaderEntry
> {
  override readonly format = BETHESDA_ARCHIVE_FORMAT;
  protected override readonly malformedEntryLabel = "Bethesda archive member";
  readonly #unavailable = new Map<string, string>();

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
    private readonly parserLimits?: BethesdaArchiveLimits,
  ) {
    super(path, "Bethesda archive", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<
    PositionalArtifactEntries<BethesdaArchiveMetadata, BethesdaReaderEntry>
  > {
    const { handle, initial } = await this.verifyCarrier(signal);
    let layout: BethesdaArchiveLayout;
    try {
      layout = await parseBethesdaArchive(
        initial.size,
        {
          read: createExactArtifactRead(
            this.format,
            handle,
            initial.size,
            signal,
          ),
          checkpoint: async () => {
            await setImmediate();
            this.assertOpen(signal);
          },
        },
        this.parserLimits,
      );
    } catch (cause: unknown) {
      throw positionalParseFailure(cause, ALLOWANCES, signal);
    }
    admitRepeatedStoredRanges(
      layout.entries,
      (entry) =>
        entry.unavailable === undefined
          ? Math.max(entry.size ?? 0, entry.storedSize)
          : null,
      initial.size,
      this.expandedBytes,
    );
    this.#unavailable.clear();
    return {
      entries: layout.entries.map((entry) => this.#readerEntry(entry)),
      coverage: {
        status: layout.limitations.length === 0 ? "complete" : "unknown",
        limitations: [...layout.limitations],
      },
      formatMetadata: layout.metadata,
    };
  }

  #readerEntry(entry: BethesdaArchiveEntry): BethesdaReaderEntry {
    const adapterKey = `${this.format}:${String(entry.metadata.index)}`;
    if (entry.unavailable !== undefined)
      this.#unavailable.set(adapterKey, entry.unavailable);
    return {
      path: entry.path,
      ...(entry.sourcePath === undefined
        ? {}
        : { sourcePath: entry.sourcePath }),
      kind: "file",
      declaredSize: entry.size,
      compressedSize:
        entry.metadata.compression === "none" ? null : entry.storedSize,
      byteOffset: entry.offset,
      byteLength: entry.storedSize,
      executable: false,
      encrypted: false,
      declaredIntegrity: null,
      unpacked: false,
      limitations:
        entry.unavailable === undefined
          ? []
          : [`Member bytes are unavailable: ${entry.unavailable}.`],
      adapterKey,
      formatMetadata: entry.metadata,
    };
  }

  protected override contentRefusal(
    entry: BethesdaReaderEntry,
  ): ArtifactReaderFailure | undefined {
    const reason = this.#unavailable.get(entry.adapterKey);
    return reason === undefined
      ? super.contentRefusal(entry)
      : new ArtifactEntryContentUnavailable(
          `Bethesda archive member ${entry.path} cannot be read: ${reason}`,
          `Member bytes are unavailable: ${reason}.`,
        );
  }

  protected override entrySource(
    entry: BethesdaReaderEntry,
    carrier: StableRegularFileDescriptor,
    member: ArtifactMemberLifecycle,
  ): Readable | undefined {
    if (entry.compressedSize === null) return undefined;
    return decodedArtifactMemberSource(member, (onStateChange) =>
      inflateMember(entry, carrier, member, onStateChange),
    );
  }
}

const inflateMember = async function* (
  entry: BethesdaReaderEntry,
  { handle }: StableRegularFileDescriptor,
  { signal, cancellationFailure }: ArtifactMemberLifecycle,
  onStateChange: (state: DecodedMemberReadState) => void,
): AsyncGenerator<Buffer> {
  const malformed = (detail: string, cause?: unknown) =>
    malformedArtifact(
      BETHESDA_ARCHIVE_FORMAT,
      `Bethesda archive member ${detail}: ${entry.path}`,
      cause === undefined ? {} : { cause },
    );
  const compressedSize = entry.compressedSize ?? 0;
  if (compressedSize === 0) throw malformed("has no zlib bytes");
  const input = readFileHandleChunks(handle, {
    start: entry.byteOffset,
    end: entry.byteOffset + compressedSize - 1,
    signal,
    cancellationFailure,
  });
  const inflate = createInflate();
  const pumping = pipeline(input, inflate);
  void pumping.catch(() => undefined);
  let bytes = 0;
  try {
    onStateChange("pending");
    for await (const chunk of inflate as AsyncIterable<Buffer>) {
      if (isAborted(signal)) throw cancellationFailure(signal.reason);
      bytes += chunk.length;
      if (bytes > (entry.declaredSize ?? 0))
        throw malformed("expands beyond its declared size");
      onStateChange("idle");
      yield chunk;
      onStateChange("pending");
    }
    await pumping.catch((cause: unknown) => {
      if (
        inflate.bytesWritten === compressedSize ||
        !hasCode(cause, /^ERR_STREAM_PREMATURE_CLOSE$/u)
      )
        throw cause;
    });
    if (inflate.bytesWritten !== compressedSize)
      throw malformed("has bytes after its zlib stream");
    onStateChange("idle");
  } catch (cause: unknown) {
    onStateChange("failed");
    if (isAborted(signal)) throw cancellationFailure(signal.reason);
    throw isZlibError(cause)
      ? malformed("is not a complete zlib stream", cause)
      : cause;
  } finally {
    input.destroy();
    inflate.destroy();
    await pumping.catch(() => undefined);
  }
};

const hasCode = (cause: unknown, code: RegExp): boolean =>
  cause instanceof Error && "code" in cause && code.test(String(cause.code));

const isZlibError = (cause: unknown): boolean =>
  hasCode(cause, /^Z_(?:DATA|BUF)_ERROR$|^Z_NEED_DICT$/u);

const ALLOWANCES: ReadonlyMap<string, PositionalParserAllowance> = new Map([
  [
    BETHESDA_TABLE_BYTES_LIMIT,
    {
      fixedAllowance: {
        name: "The Bethesda archive table byte allowance",
        unit: "bytes",
      },
      boundary: "memory",
    },
  ],
  [
    BETHESDA_FILE_COUNT_LIMIT,
    {
      fixedAllowance: {
        name: "The Bethesda archive file count allowance",
        unit: "files",
      },
      boundary: "capacity",
    },
  ],
]);
