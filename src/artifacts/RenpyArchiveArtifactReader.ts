import {
  layoutRenpyArchive,
  parseRenpyArchiveHeader,
  RENPY_ARCHIVE_FORMAT,
  RENPY_HEADER_READ_BYTES,
  RENPY_PADDING,
  type RenpyArchiveEntry,
  type RenpyArchiveLayout,
} from "../domain/renpyArchive.js";
import type {
  RenpyArchiveEntryMetadata,
  RenpyArchiveMetadata,
} from "../domain/formatMetadata/renpyArchiveMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  DEFAULT_RENPY_INDEX_LIMITS,
  indexLimit,
  readRenpyIndex,
  RENPY_INDEX_BYTES_LIMIT,
  RENPY_INDEX_MEMORY_LIMIT,
  RENPY_INDEX_STEPS_LIMIT,
  type RenpyIndexLimits,
} from "./renpyIndexPickle.js";
import {
  ArtifactEntryContentUnavailable,
  type ArtifactEntry,
  type ArtifactReaderFailure,
} from "../resources/index.js";
import { admitRepeatedStoredRanges } from "./artifactExpansionAdmission.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  positionalParseFailure,
  type PositionalArtifactEntries,
  type PositionalParserAllowance,
} from "./PositionalArtifactReader.js";

type RenpyReaderEntry = ArtifactEntry & {
  readonly formatMetadata: RenpyArchiveEntryMetadata;
};

export class RenpyArchiveArtifactReader extends PositionalArtifactReader<
  RenpyArchiveMetadata,
  RenpyReaderEntry
> {
  override readonly format = RENPY_ARCHIVE_FORMAT;
  protected override readonly malformedEntryLabel = "Ren'Py archive member";
  readonly #unavailable = new Map<string, string>();

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
    private readonly indexLimits: RenpyIndexLimits = DEFAULT_RENPY_INDEX_LIMITS,
  ) {
    super(path, "Ren'Py archive", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<
    PositionalArtifactEntries<RenpyArchiveMetadata, RenpyReaderEntry>
  > {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    let layout: RenpyArchiveLayout;
    try {
      const read = createExactArtifactRead(
        this.format,
        handle,
        fileSize,
        signal,
      );
      const header = parseRenpyArchiveHeader(
        await read(0, Math.min(fileSize, RENPY_HEADER_READ_BYTES)),
        fileSize,
      );
      const storedIndex = fileSize - header.indexOffset;
      const { maxIndexBytes } = this.indexLimits;
      if (storedIndex > maxIndexBytes)
        throw indexLimit(RENPY_INDEX_BYTES_LIMIT, maxIndexBytes, "bytes");
      const index = readRenpyIndex(
        await read(header.indexOffset, storedIndex),
        header.indexOffset,
        this.indexLimits,
      );
      this.assertOpen(signal);
      layout = await layoutRenpyArchive(
        fileSize,
        header,
        index,
        async (offset) =>
          RENPY_PADDING.equals(await read(offset, RENPY_PADDING.length)),
      );
    } catch (cause: unknown) {
      throw positionalParseFailure(cause, ALLOWANCES, signal);
    }
    admitRepeatedStoredRanges(
      layout.entries,
      (entry) => (entry.unavailable === undefined ? entry.size : null),
      fileSize,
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

  #readerEntry(entry: RenpyArchiveEntry): RenpyReaderEntry {
    const adapterKey = `${this.format}:${String(entry.metadata.index)}`;
    if (entry.unavailable !== undefined)
      this.#unavailable.set(adapterKey, entry.unavailable);
    return {
      path: entry.path,
      ...(entry.path === entry.metadata.stored_name
        ? {}
        : { sourcePath: entry.metadata.stored_name }),
      kind: "file",
      declaredSize: entry.size,
      compressedSize: null,
      byteOffset: entry.offset,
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
    entry: RenpyReaderEntry,
  ): ArtifactReaderFailure | undefined {
    const reason = this.#unavailable.get(entry.adapterKey);
    return reason === undefined
      ? super.contentRefusal(entry)
      : new ArtifactEntryContentUnavailable(
          `Ren'Py archive member ${entry.path} cannot be read: ${reason}`,
          `Member bytes are unavailable: ${reason}.`,
        );
  }
}

const ALLOWANCES: ReadonlyMap<string, PositionalParserAllowance> = new Map([
  [
    RENPY_INDEX_BYTES_LIMIT,
    {
      fixedAllowance: {
        name: "The Ren'Py archive index byte allowance",
        unit: "bytes",
      },
      boundary: "memory",
    },
  ],
  [
    RENPY_INDEX_MEMORY_LIMIT,
    {
      fixedAllowance: {
        name: "The Ren'Py archive index memory allowance",
        unit: "bytes",
      },
      boundary: "memory",
    },
  ],
  [
    RENPY_INDEX_STEPS_LIMIT,
    {
      fixedAllowance: {
        name: "The Ren'Py archive index step allowance",
        unit: "count",
      },
      boundary: "capacity",
    },
  ],
]);
