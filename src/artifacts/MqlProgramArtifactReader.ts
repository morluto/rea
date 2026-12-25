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
  PaddingByteCounts,
  scanArtifactPadding,
} from "./ArtifactPaddingScan.js";
import {
  PositionalArtifactReader,
  positionalRegionEntry,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

const OPAQUE_ENTRY =
  "Stored bytes as found in the file. REA does not decode, decompress or decrypt them, and their encoding is unknown.";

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
    const outside = new PaddingByteCounts();
    const padding = new PaddingByteCounts();
    const ranges = [
      ...layout.unclaimedRanges.map((range) => ({ ...range, counts: outside })),
      ...layout.slotPaddingRanges.map((range) => ({
        ...range,
        counts: padding,
      })),
    ].sort((left, right) => left.offset - right.offset);
    await scanArtifactPadding({
      ranges,
      budget: expansionBudget,
      read,
      assertOpen: () => this.assertOpen(signal),
    });
    const limitations = [...layout.limitations];
    for (const [place, stats] of [
      ["outside the MQL resource slots", outside],
      ["in MQL resource slot padding", padding],
    ] as const) {
      if (stats.nonzeroBytes > 0)
        limitations.push(
          `${String(stats.nonzeroBytes)} non-NUL byte(s) ${place}, the first at offset ${String(stats.firstNonzero)}, were not exposed as entries.`,
        );
      if (stats.uncheckedBytes > 0)
        limitations.push(
          `${String(stats.uncheckedBytes)} byte(s) ${place}, the first at offset ${String(stats.firstUnchecked)}, were not checked because the optional scan exhausted artifact_limits.expanded_bytes.`,
        );
    }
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
