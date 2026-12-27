import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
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

export class RegfHiveArtifactReader extends PositionalArtifactReader<RegfHiveMetadata> {
  override readonly format = REGF_HIVE_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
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
      layout,
      this.format,
      initial.size,
      this.expandedBytes,
    );
  }
}
