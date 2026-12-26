import {
  DEFAULT_XBE_READER_LIMITS,
  type XbeReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { hexLiteral } from "../domain/hexLiteral.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { unaccountedRanges } from "../domain/unaccountedBytes.js";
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
import {
  artifactParseFailure,
  artifactReaderLimitFailure,
} from "../resources/index.js";
import { admitPositionalRegionBytes } from "./artifactExpansionAdmission.js";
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

const uncoveredLimitations = async (
  read: ReturnType<typeof createExactArtifactRead>,
  regions: readonly XbeRegion[],
  fileSize: number,
  budget: number,
): Promise<readonly string[]> => {
  const counts = new PaddingByteCounts();
  await scanArtifactPadding({
    ranges: Array.from(
      unaccountedRanges(
        0,
        fileSize,
        regions.map(({ offset, length }) => ({ offset, size: length })),
      ),
      (range) => ({ ...range, counts }),
    ),
    budget,
    read,
  });
  const { nonzeroBytes, firstNonzero, uncheckedBytes, firstUnchecked } = counts;
  return [
    ...(firstNonzero === undefined
      ? []
      : [
          `${String(nonzeroBytes)} nonzero byte(s) lie outside the headers and every section, the first at offset ${hexLiteral(firstNonzero)}, and are not exposed as entries.`,
        ]),
    ...(firstUnchecked === undefined
      ? []
      : [
          `${String(uncheckedBytes)} byte(s) outside the headers and every section, the first at offset ${hexLiteral(firstUnchecked)}, were not checked because the scan reached artifact_limits.expanded_bytes (${String(budget)} bytes). Raise that limit on the next call to check them.`,
        ]),
  ];
};

export class XbeArtifactReader extends PositionalArtifactReader<XbeMetadata> {
  override readonly format = XBE_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly limits: XbeReaderLimits = DEFAULT_XBE_READER_LIMITS,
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
    let uncovered: readonly string[];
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
      if (headersLength > this.limits.header_bytes)
        throw artifactReaderLimitFailure(
          "artifact_limits.xbe.header_bytes",
          this.limits.header_bytes,
          "bytes",
          headersLength,
          "memory",
        );
      image = parseXbe(await read(0, headersLength), fileSize);
      uncovered = await uncoveredLimitations(
        read,
        image.entries,
        fileSize,
        admitPositionalRegionBytes(image.entries, fileSize, this.expandedBytes),
      );
      this.assertOpen(signal);
    } catch (cause: unknown) {
      if (cause instanceof ParseFailureError)
        throw artifactParseFailure(cause, signal);
      throw cause;
    }
    const limitations = [...image.limitations, ...uncovered];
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
