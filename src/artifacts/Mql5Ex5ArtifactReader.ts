import type { Mql5Ex5Metadata } from "../domain/formatMetadata/mql5Metadata.js";
import {
  MQL5_EX5_HEADER_BYTES,
  MQL5_EX5_RESOURCES_LIMIT,
  mql5Ex5ResourceTableRange,
  parseMql5Ex5Header,
  parseMql5Ex5Layout,
  type Mql5Ex5Layout,
} from "../domain/mql5Ex5.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  artifactFixedLimitFailure,
  artifactParseFailure,
  malformedArtifact,
  type ArtifactReaderFailure,
} from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
} from "./PositionalArtifactReader.js";

/** Stored bytes of the body or a resource, whose encoding REA does not decode. */
const OPAQUE_ENTRY =
  "Stored bytes as found in the file. REA does not decode, decompress or decrypt them, and their encoding is unknown.";

/**
 * MetaTrader 5 compiled MQL5 program: header facts, `#property` slots, and
 * the opaque body and resource payloads as stored byte ranges. Nothing is
 * decrypted, decompressed or executed.
 */
export class Mql5Ex5ArtifactReader extends PositionalArtifactReader<Mql5Ex5Metadata> {
  override readonly format = "mql5-ex5" as const;

  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    super(path, "MQL5 EX5", admitted);
  }

  formatMetadata(): Mql5Ex5Metadata | undefined {
    const metadata = this.preparedFormatMetadata;
    return metadata === undefined ? undefined : structuredClone(metadata);
  }

  protected override entryEndedEarly(
    entry: PositionalArtifactEntry,
  ): ArtifactReaderFailure {
    return malformedArtifact(
      "mql5-ex5",
      `MQL5 EX5 region ended early: ${entry.path}`,
    );
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<Mql5Ex5Metadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    const read = createExactArtifactRead(this.format, handle, fileSize, signal);
    let layout: Mql5Ex5Layout;
    try {
      const header = parseMql5Ex5Header(
        await read(0, Math.min(MQL5_EX5_HEADER_BYTES, fileSize)),
        fileSize,
      );
      const range = mql5Ex5ResourceTableRange(header, fileSize);
      const table =
        range === undefined
          ? undefined
          : await read(range.offset, range.length);
      this.assertOpen(signal);
      layout = parseMql5Ex5Layout(header, table, fileSize);
    } catch (cause: unknown) {
      if (
        cause instanceof ParseFailureError &&
        cause.failure.kind === "limit" &&
        cause.failure.limit.name === MQL5_EX5_RESOURCES_LIMIT
      )
        throw artifactFixedLimitFailure(
          {
            name: "The MQL5 EX5 resource record allowance",
            kind: "parser",
            limit: cause.failure.limit.maximum,
            unit: "records",
          },
          cause.message,
          "capacity",
          { cause },
        );
      throw artifactParseFailure(cause, signal);
    }
    return {
      entries: layout.regions.map((region): PositionalArtifactEntry => ({
        path: region.path,
        kind: "file",
        declaredSize: region.length,
        compressedSize: null,
        executable: false,
        encrypted: false,
        byteOffset: region.offset,
        declaredIntegrity: null,
        unpacked: false,
        limitations: [OPAQUE_ENTRY],
        adapterKey: `mql5-ex5:${region.path}`,
        formatMetadata: region.metadata,
      })),
      coverage: {
        status: layout.limitations.length === 0 ? "complete" : "unknown",
        limitations: [...layout.limitations],
      },
      formatMetadata: layout.metadata,
    };
  }
}
