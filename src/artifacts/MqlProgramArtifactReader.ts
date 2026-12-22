import { readerCoverageFromLimitations } from "./ArtifactTraversalObservation.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { admitArtifactExpansion } from "./artifactExpansionAdmission.js";
import type { MqlProgramMetadata } from "../domain/formatMetadata/mqlProgramMetadata.js";
import {
  MQL_PROGRAM_HEADER_BYTES,
  MQL_PROGRAM_RESOURCES_LIMIT,
  mqlProgramResourceTableRange,
  parseMqlProgramHeader,
  parseMqlProgramLayout,
  type MqlProgramLayout,
} from "../domain/mqlProgram.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  artifactFixedLimitFailure,
  artifactParseFailure,
} from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  positionalRegionEntry,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

const OPAQUE_ENTRY =
  "Stored bytes as found in the file. REA does not decode, decompress or decrypt them, and their encoding is unknown.";
const GAP_SCAN_CHUNK_BYTES = 64 * 1024;

export class MqlProgramArtifactReader extends PositionalArtifactReader<MqlProgramMetadata> {
  override readonly format = "mql-program" as const;
  protected override readonly malformedEntryLabel = "MQL program region";

  readonly #expandedBytes: number | undefined;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytes?: number,
  ) {
    super(path, "MQL program", admitted);
    this.#expandedBytes = expandedBytes;
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<MqlProgramMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    const read = createExactArtifactRead(this.format, handle, fileSize, signal);
    let layout: MqlProgramLayout;
    try {
      const header = parseMqlProgramHeader(
        await read(0, Math.min(MQL_PROGRAM_HEADER_BYTES, fileSize)),
        fileSize,
      );
      const range = mqlProgramResourceTableRange(header, fileSize);
      const table =
        range === undefined
          ? undefined
          : await read(range.offset, range.length);
      this.assertOpen(signal);
      layout = parseMqlProgramLayout(header, table, fileSize);
    } catch (cause: unknown) {
      if (
        cause instanceof ParseFailureError &&
        cause.failure.kind === "limit" &&
        cause.failure.limit.name === MQL_PROGRAM_RESOURCES_LIMIT
      )
        throw artifactFixedLimitFailure(
          {
            name: "The MQL program resource record allowance",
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
    const expansionBudget =
      this.#expandedBytes ?? artifactExpansionBudgetBytes(fileSize);
    const declaredBytes = layout.regions.reduce(
      (total, region) => total + region.length,
      0,
    );
    admitArtifactExpansion(declaredBytes, expansionBudget);
    let remainingScan = expansionBudget;
    const places = [
      "outside the MQL resource slots",
      "in MQL resource slot padding",
    ] as const;
    const scanned = places.map(() => ({
      nonzeroBytes: 0,
      firstNonzero: undefined as number | undefined,
      uncheckedBytes: 0,
      firstUnchecked: undefined as number | undefined,
    }));
    const ranges = [
      ...layout.unclaimedRanges.map((range) => ({ ...range, place: 0 })),
      ...layout.slotPaddingRanges.map((range) => ({ ...range, place: 1 })),
    ].sort((left, right) => left.offset - right.offset);
    for (const range of ranges) {
      const stats = scanned[range.place];
      if (stats === undefined) continue;
      let cursor = range.offset;
      const end = cursor + range.length;
      while (cursor < end && remainingScan > 0) {
        const chunk = await read(
          cursor,
          Math.min(end - cursor, remainingScan, GAP_SCAN_CHUNK_BYTES),
        );
        this.assertOpen(signal);
        for (let index = 0; index < chunk.length; index += 1) {
          if (chunk[index] !== 0) {
            stats.nonzeroBytes += 1;
            stats.firstNonzero ??= cursor + index;
          }
        }
        cursor += chunk.length;
        remainingScan -= chunk.length;
      }
      if (cursor < end) {
        stats.uncheckedBytes += end - cursor;
        stats.firstUnchecked ??= cursor;
      }
    }
    const limitations = [...layout.limitations];
    places.forEach((place, index) => {
      const stats = scanned[index];
      if (stats === undefined) return;
      if (stats.nonzeroBytes > 0)
        limitations.push(
          `${String(stats.nonzeroBytes)} non-NUL byte(s) ${place}, the first at offset ${String(stats.firstNonzero)}, were not exposed as entries.`,
        );
      if (stats.uncheckedBytes > 0)
        limitations.push(
          `${String(stats.uncheckedBytes)} byte(s) ${place}, the first at offset ${String(stats.firstUnchecked)}, were not checked because the optional scan exhausted artifact_limits.expanded_bytes.`,
        );
    });
    return {
      entries: layout.regions.map((region) =>
        positionalRegionEntry(region, "mql-program", region.metadata, [
          OPAQUE_ENTRY,
        ]),
      ),
      coverage: readerCoverageFromLimitations(limitations),
      formatMetadata: layout.metadata,
    };
  }
}
