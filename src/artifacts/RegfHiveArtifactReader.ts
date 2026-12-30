import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import {
  DEFAULT_REGF_HIVE_READER_LIMITS,
  type RegfHiveReaderLimits,
} from "../domain/artifactReaderLimits.js";
import type { RegfHiveMetadata } from "../domain/formatMetadata/regfHiveMetadata.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import {
  REGF_HIVE_FORMAT,
  parseRegfHive,
  type RegfHiveLayout,
} from "../domain/windows/regfHive.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactParseFailure } from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  budgetedPositionalEntries,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

const withinExpansionAllowance = (
  layout: RegfHiveLayout,
  allowance: number,
): RegfHiveLayout => {
  let total = 0;
  const regions = layout.regions.filter((region) => {
    total += region.length;
    return total <= allowance;
  });
  const omitted = layout.regions.length - regions.length;
  return omitted === 0
    ? layout
    : {
        ...layout,
        regions,
        complete: false,
        limitations: [
          ...layout.limitations,
          `${String(omitted)} hive bin member(s) are not offered because their bytes exceed artifact_limits.expanded_bytes (${String(allowance)}).`,
        ],
      };
};

export class RegfHiveArtifactReader extends PositionalArtifactReader<RegfHiveMetadata> {
  override readonly format = REGF_HIVE_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
    private readonly limits: RegfHiveReaderLimits = DEFAULT_REGF_HIVE_READER_LIMITS,
  ) {
    super(path, "registry hive", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<RegfHiveMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const read = createExactArtifactRead(
      this.format,
      handle,
      initial.size,
      signal,
    );
    let layout: RegfHiveLayout;
    try {
      layout = await parseRegfHive(initial.size, {
        read,
        binLimit: this.limits.bin_count,
        budgetBytes: artifactExpansionBudgetBytes(
          initial.size,
          this.expandedBytes,
        ),
      });
      this.assertOpen(signal);
    } catch (cause: unknown) {
      if (cause instanceof ParseFailureError)
        throw artifactParseFailure(cause, signal);
      throw cause;
    }
    return budgetedPositionalEntries(
      withinExpansionAllowance(
        layout,
        artifactExpansionBudgetBytes(initial.size, this.expandedBytes),
      ),
      this.format,
      initial.size,
      this.expandedBytes,
    );
  }
}
