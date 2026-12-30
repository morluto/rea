import {
  ANVIL_REGION_FORMAT,
  parseAnvilRegion,
  type AnvilRegionLayout,
} from "../domain/anvilRegion.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import type { AnvilRegionMetadata } from "../domain/formatMetadata/anvilRegionMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactParseFailure } from "../resources/index.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PaddingByteCounts,
  scanArtifactPadding,
} from "./ArtifactPaddingScan.js";
import {
  PositionalArtifactReader,
  budgetedPositionalEntries,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

export class AnvilRegionArtifactReader extends PositionalArtifactReader<AnvilRegionMetadata> {
  override readonly format = ANVIL_REGION_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
  ) {
    super(path, "Anvil region", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<AnvilRegionMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const read = createExactArtifactRead(
      this.format,
      handle,
      initial.size,
      signal,
    );
    let layout: AnvilRegionLayout;
    try {
      layout = await parseAnvilRegion(initial.size, {
        read,
        scanPadding: async (ranges) => {
          const scanned = ranges.map((range) => ({
            ...range,
            counts: new PaddingByteCounts(),
          }));
          await scanArtifactPadding({
            ranges: scanned,
            budget: artifactExpansionBudgetBytes(
              initial.size,
              this.expandedBytes,
            ),
            read,
          });
          return scanned.map(({ counts }) => {
            if (counts.firstNonzero !== undefined) return "nonzero";
            return counts.firstUnchecked === undefined ? "zero" : "unchecked";
          });
        },
      });
      this.assertOpen(signal);
    } catch (cause: unknown) {
      if (cause instanceof ParseFailureError)
        throw artifactParseFailure(cause, signal);
      throw cause;
    }
    return budgetedPositionalEntries(
      layout,
      this.format,
      initial.size,
      this.expandedBytes,
    );
  }
}
