import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { hexLiteral } from "../domain/hexLiteral.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import {
  XBE_FORMAT,
  XBE_IMAGE_HEADER_BYTES,
  assertXbeImageHeader,
  parseXbe,
  xbeHeadersBytes,
  type XbeImage,
  type XbeMetadata,
  type XbeRegion,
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

const PADDING_SCAN_CHUNK_BYTES = 64 * 1024;

const uncoveredLimitation = async (
  read: (offset: number, length: number) => Promise<Uint8Array>,
  regions: readonly XbeRegion[],
  fileSize: number,
): Promise<string | undefined> => {
  let covered = 0;
  let nonzero = 0;
  let first: number | undefined;
  const scanTo = async (end: number): Promise<void> => {
    while (covered < end) {
      const chunk = await read(
        covered,
        Math.min(end - covered, PADDING_SCAN_CHUNK_BYTES),
      );
      for (let index = 0; index < chunk.length; index += 1)
        if (chunk[index] !== 0) {
          nonzero += 1;
          first ??= covered + index;
        }
      covered += chunk.length;
    }
  };
  for (const region of regions
    .filter(({ length }) => length > 0)
    .sort((left, right) => left.offset - right.offset)) {
    await scanTo(region.offset);
    covered = Math.max(covered, region.offset + region.length);
  }
  await scanTo(fileSize);
  return first === undefined
    ? undefined
    : `${String(nonzero)} nonzero byte(s) lie outside the headers and every section, the first at offset ${hexLiteral(first)}, and are not exposed as entries.`;
};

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
    let image: XbeImage;
    let uncovered: string | undefined;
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
      uncovered = await uncoveredLimitation(read, image.entries, fileSize);
      this.assertOpen(signal);
    } catch (cause: unknown) {
      if (cause instanceof ParseFailureError)
        throw artifactParseFailure(cause, signal);
      throw cause;
    }
    const limitations =
      uncovered === undefined
        ? image.limitations
        : [...image.limitations, uncovered];
    return budgetedPositionalEntries(
      {
        regions: image.entries,
        complete: limitations.length === 0,
        limitations,
        metadata: image.metadata,
      },
      this.format,
      fileSize,
      this.expandedBytes,
    );
  }
}
