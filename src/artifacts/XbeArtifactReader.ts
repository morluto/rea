import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import {
  XBE_FORMAT,
  XBE_IMAGE_HEADER_BYTES,
  assertXbeImageHeader,
  parseXbe,
  xbeHeadersBytes,
  type XbeMetadata,
} from "../domain/xbe.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactParseFailure } from "../resources/index.js";
import { admitArtifactExpansion } from "./artifactExpansionAdmission.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  budgetedPositionalEntries,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

export class XbeArtifactReader extends PositionalArtifactReader<XbeMetadata> {
  override readonly format = XBE_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
  ) {
    super(path, "XBE", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<XbeMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    let image: ReturnType<typeof parseXbe>;
    try {
      const read = createExactArtifactRead(
        this.format,
        handle,
        fileSize,
        signal,
      );
      const imageHeader = await read(
        0,
        Math.min(fileSize, XBE_IMAGE_HEADER_BYTES),
      );
      assertXbeImageHeader(imageHeader, fileSize);
      const headersLength = Math.min(
        fileSize,
        Math.max(XBE_IMAGE_HEADER_BYTES, xbeHeadersBytes(imageHeader)),
      );
      admitArtifactExpansion(
        headersLength,
        this.expandedBytes ?? artifactExpansionBudgetBytes(fileSize),
      );
      image = parseXbe(await read(0, headersLength), fileSize);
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
