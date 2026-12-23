import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import {
  DEFAULT_XBE_READER_LIMITS,
  type XbeReaderLimits,
} from "../domain/artifactReaderLimits.js";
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
import {
  artifactParseFailure,
  artifactReaderLimitFailure,
} from "../resources/index.js";
import { admitPositionalRegionBytes } from "./artifactExpansionAdmission.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  budgetedPositionalEntries,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

const PADDING_SCAN_CHUNK_BYTES = 64 * 1024;

const uncoveredLimitations = async (
  read: (offset: number, length: number) => Promise<Uint8Array>,
  regions: readonly XbeRegion[],
  fileSize: number,
  scanBytes: number,
): Promise<readonly string[]> => {
  let covered = 0;
  let remaining = scanBytes;
  let nonzero = 0;
  let firstNonzero: number | undefined;
  let unchecked = 0;
  let firstUnchecked: number | undefined;
  const scanTo = async (end: number): Promise<void> => {
    while (covered < end && remaining > 0) {
      const chunk = await read(
        covered,
        Math.min(end - covered, remaining, PADDING_SCAN_CHUNK_BYTES),
      );
      for (let index = 0; index < chunk.length; index += 1)
        if (chunk[index] !== 0) {
          nonzero += 1;
          firstNonzero ??= covered + index;
        }
      covered += chunk.length;
      remaining -= chunk.length;
    }
    if (covered < end) {
      unchecked += end - covered;
      firstUnchecked ??= covered;
      covered = end;
    }
  };
  for (const region of regions
    .filter(({ length }) => length > 0)
    .sort((left, right) => left.offset - right.offset)) {
    await scanTo(region.offset);
    covered = Math.max(covered, region.offset + region.length);
  }
  await scanTo(fileSize);
  return [
    ...(firstNonzero === undefined
      ? []
      : [
          `${String(nonzero)} nonzero byte(s) lie outside the headers and every section, the first at offset ${hexLiteral(firstNonzero)}, and are not exposed as entries.`,
        ]),
    ...(firstUnchecked === undefined
      ? []
      : [
          `${String(unchecked)} byte(s) outside the headers and every section, the first at offset ${hexLiteral(firstUnchecked)}, were not checked because the scan reached artifact_limits.expanded_bytes (${String(scanBytes)} bytes). Raise that limit on the next call to check them.`,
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
    const budget = this.expandedBytes ?? artifactExpansionBudgetBytes(fileSize);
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
      admitPositionalRegionBytes(image.entries, fileSize, budget);
      uncovered = await uncoveredLimitations(
        read,
        image.entries,
        fileSize,
        budget,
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
      budget,
    );
  }
}
