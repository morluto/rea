import { ParseFailureError } from "../domain/parseFailure.js";
import {
  PSX_EXE_FORMAT,
  PSX_EXE_HEADER_BYTES,
  parsePsxExe,
  type PsxExeMetadata,
} from "../domain/psxExe.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactParseFailure } from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  budgetedPositionalEntries,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

/**
 * PlayStation executable. Header facts come from the domain parser;
 * `header.bin` and `text.bin` are stored ranges. Nothing is executed or
 * patched, and a size disagreement stays a limitation.
 */
export class PsxExeArtifactReader extends PositionalArtifactReader<PsxExeMetadata> {
  override readonly format = PSX_EXE_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
  ) {
    super(path, "PS-X EXE", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<PsxExeMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    let image: ReturnType<typeof parsePsxExe>;
    try {
      const read = createExactArtifactRead(
        this.format,
        handle,
        fileSize,
        signal,
      );
      image = parsePsxExe(
        await read(0, Math.min(fileSize, PSX_EXE_HEADER_BYTES)),
        fileSize,
      );
      this.assertOpen(signal);
    } catch (cause: unknown) {
      if (cause instanceof ParseFailureError)
        throw artifactParseFailure(cause, signal);
      throw cause;
    }
    return budgetedPositionalEntries(
      {
        regions: image.entries,
        complete: image.limitations.length === 0,
        limitations: image.limitations,
        metadata: image.metadata,
      },
      this.format,
      fileSize,
      this.expandedBytes,
    );
  }
}
