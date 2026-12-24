import {
  ANVIL_REGION_FORMAT,
  parseAnvilRegion,
  type AnvilRegionLayout,
} from "../domain/anvilRegion.js";
import type { AnvilRegionMetadata } from "../domain/formatMetadata/anvilRegionMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactParseFailure } from "../resources/index.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  budgetedPositionalEntries,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

const SCAN_BYTES = 64 * 1024;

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
        hasNonzeroByte: async (offset, length) => {
          for (let done = 0; done < length; done += SCAN_BYTES) {
            const bytes = await read(
              offset + done,
              Math.min(SCAN_BYTES, length - done),
            );
            if (bytes.some((byte) => byte !== 0)) return true;
          }
          return false;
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
