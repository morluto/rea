import { isDeepStrictEqual } from "node:util";
import { constants as zlibConstants, inflateSync } from "node:zlib";

import type {
  CompareWebScreenshotsInput,
  WebScreenshotArtifact,
  WebScreenshotDiff,
} from "./webScreenshot.js";
import {
  AnalysisResourceConstraintError,
  fixedCeilingConstraint,
  unsupportedTarget,
} from "./analysisErrorCore.js";
import {
  createWebScreenshotArtifact,
  decodeCanonicalBase64,
  DEFAULT_REGION_CELL_PIXELS,
  DEFAULT_MAX_REGIONS,
} from "./webScreenshot.js";
import {
  ChangedRegionGrid,
  DiffImageWriter,
  diffImageRawBytes,
} from "./pngChangedRegions.js";
import {
  createPngChunkReader,
  hasPngSignature,
  readPngIhdrFacts,
  type PngIhdrFacts,
} from "./pngHeader.js";
import { BinaryReader } from "./binaryContainer.js";
import { parameterBudgetLimit } from "./parameterBudget.js";
import {
  SCREENSHOT_REGION_PIXEL_VISIT_BUDGET,
  SCREENSHOT_WORKING_MEMORY_BUDGET,
} from "./screenshotRegion.js";
import {
  estimateScreenshotRegionBytes,
  admitScreenshotRegions,
  compareScreenshotRegions,
  identicalScreenshotRegions,
} from "./screenshotRegionDiff.js";

type PngField = "before" | "after" | "image";

export class InvalidPngError extends TypeError {
  constructor(
    readonly field: PngField,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

interface DecodedPng {
  readonly width: number;
  readonly height: number;
  readonly rgba: Buffer;
}

interface IndexedPng {
  readonly bitDepth: number;
  readonly palette: Buffer;
  readonly alpha: Buffer | undefined;
}

interface ParsedPng {
  readonly field: PngField;
  readonly bytes: Buffer;
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly rowBytes: number;
  readonly indexed: IndexedPng | undefined;
  readonly compressed: readonly Buffer[];
  readonly compressedBytes: number;
  readonly transparentColor: readonly number[] | undefined;
  readonly expectedRawBytes: bigint;
  readonly rgbaBytes: bigint;
}

const PNG_INFLATE_CHUNK_BYTES = zlibConstants.Z_DEFAULT_CHUNK;

const sameImageData = (before: ParsedPng, after: ParsedPng): boolean => {
  if (before.compressedBytes !== after.compressedBytes) return false;
  let rightIndex = 0;
  let rightOffset = 0;
  for (const left of before.compressed) {
    let start = 0;
    while (start < left.length) {
      const right = after.compressed[rightIndex]!;
      const size = Math.min(left.length - start, right.length - rightOffset);
      if (
        left.compare(
          right,
          rightOffset,
          rightOffset + size,
          start,
          start + size,
        ) !== 0
      )
        return false;
      start += size;
      rightOffset += size;
      if (rightOffset === right.length) {
        rightIndex++;
        rightOffset = 0;
      }
    }
  }
  return true;
};

const samePixelFormat = (before: ParsedPng, after: ParsedPng): boolean =>
  before.channels === after.channels &&
  isDeepStrictEqual(before.indexed, after.indexed) &&
  isDeepStrictEqual(before.transparentColor, after.transparentColor);

export const comparePngScreenshots = ({
  region_cell_pixels = DEFAULT_REGION_CELL_PIXELS,
  max_regions = DEFAULT_MAX_REGIONS,
  include_diff_image = false,
  max_working_memory_bytes = SCREENSHOT_WORKING_MEMORY_BUDGET.default_value,
  ...input
}: Omit<
  CompareWebScreenshotsInput,
  "region_cell_pixels" | "max_regions" | "include_diff_image"
> &
  Partial<
    Pick<
      CompareWebScreenshotsInput,
      "region_cell_pixels" | "max_regions" | "include_diff_image"
    >
  >): WebScreenshotDiff => {
  const regionMetadataBytes =
    input.regions === undefined
      ? undefined
      : estimateScreenshotRegionBytes(input.regions);
  admitEncodedInputPair(
    input.before,
    input.after,
    max_working_memory_bytes,
    regionMetadataBytes,
  );
  const beforePlan = parsePng(input.before, "before");
  const samePng = input.before.data_base64 === input.after.data_base64;
  const afterPlan = samePng ? beforePlan : parsePng(input.after, "after");
  const sameSize =
    beforePlan.width === afterPlan.width &&
    beforePlan.height === afterPlan.height;
  const outputs = {
    region_cell_pixels,
    max_regions,
    include_diff_image,
  };
  const canRetainScanlines = admitPngPair(
    beforePlan,
    afterPlan,
    max_working_memory_bytes,
    regionMetadataBytes,
    sameSize ? outputs : undefined,
  );
  if (input.regions !== undefined)
    admitScreenshotRegions(
      beforePlan,
      afterPlan,
      input.regions,
      input.max_region_pixel_visits ??
        SCREENSHOT_REGION_PIXEL_VISIT_BUDGET.default_value,
    );
  const context = {
    before: dimensions(beforePlan),
    after: dimensions(afterPlan),
    channel_threshold: input.channel_threshold,
  };
  if (!sameSize) {
    validatePngPixels(beforePlan);
    validatePngPixels(afterPlan);
    return {
      status: "dimension_mismatch",
      changed_bounds: null,
      ...(input.regions === undefined ? {} : { region_diffs: null }),
      ...context,
      compared_pixels: 0,
      changed_pixels: null,
      changed_ratio: null,
      maximum_channel_delta: null,
      mean_absolute_channel_delta: null,
      limitations: limitations(),
    };
  }
  const pair = decodePngPair(beforePlan, afterPlan, canRetainScanlines);
  if (pair === undefined) {
    return {
      ...context,
      ...identicalScreenshotRegions(beforePlan, input.regions),
      limitations: limitations(),
    };
  }
  const { before, after } = pair;
  const grid = new ChangedRegionGrid(
    before.width,
    before.height,
    outputs.region_cell_pixels,
  );
  let diffImage: DiffImageWriter | undefined;
  const metrics = compareScreenshotRegions(
    before,
    after,
    input.channel_threshold,
    input.regions,
    (x, y) => {
      grid.record(x, y);
      if (include_diff_image) {
        diffImage ??= new DiffImageWriter(before.width, before.height);
        diffImage.pixel(x, y);
      }
    },
  );
  if (metrics.status === "identical")
    return { ...context, ...metrics, limitations: limitations() };
  const changedRegions = grid.regions(outputs.max_regions);
  return {
    ...context,
    ...metrics,
    changed_regions: changedRegions,
    ...(diffImage === undefined
      ? {}
      : {
          diff_image: createWebScreenshotArtifact(diffImage.encode(after.rgba)),
        }),
    limitations: [
      ...limitations(),
      ...(changedRegions.omitted > 0
        ? [
            "Returned the " +
              String(changedRegions.items.length) +
              " largest of " +
              String(changedRegions.total) +
              " changed regions; raise max_regions or region_cell_pixels to see the rest.",
          ]
        : []),
    ],
  };
};

export const isOneColourPng = (dataBase64: string): boolean | undefined => {
  try {
    const plan = parsePng({ data_base64: dataBase64 }, "image");
    admitPngPair(plan, plan, SCREENSHOT_WORKING_MEMORY_BUDGET.default_value);
    const samples = readSamples(plan, "temporary");
    if (plan.indexed !== undefined)
      return inspectPaletteSamples(samples, plan, plan.indexed).oneColour;
    return samples
      .subarray(plan.channels)
      .equals(samples.subarray(0, -plan.channels));
  } catch {
    return undefined;
  }
};

const parsePng = (
  artifact: Pick<WebScreenshotArtifact, "data_base64">,
  field: PngField,
): ParsedPng => {
  const invalid = (message: string) => new InvalidPngError(field, message);
  const bytes = decodeCanonicalBase64(artifact.data_base64);
  if (bytes === undefined || !hasPngSignature(bytes))
    throw invalid("Invalid PNG signature");
  const readChunk = createPngChunkReader(bytes);
  let offset = 8;
  let header: PngIhdrFacts | undefined;
  const compressed: Buffer[] = [];
  let compressedBytes = 0;
  let sawEnd = false;
  let palette: Buffer | undefined;
  let paletteAlpha: Buffer | undefined;
  let imageDataEnded = false;
  let transparentColor: readonly number[] | undefined;
  let sawTransparency = false;
  let sawAnimationControl = false;
  let unsupportedReason: string | undefined;
  while (offset < bytes.length) {
    const chunk = readChunk(offset);
    if (!chunk.ok) throw invalid(chunk.error);
    const { type, data, nextOffset } = chunk.value;
    const length = data.length;
    if (type !== "IDAT" && compressed.length > 0) imageDataEnded = true;
    if (type === "IHDR") {
      if (offset !== 8 || header !== undefined)
        throw invalid("Invalid PNG header order");
      const parsed = readPngIhdrFacts(data);
      if (!parsed.ok) throw invalid(parsed.error);
      header = parsed.value;
    } else if (header === undefined) throw invalid("Invalid PNG header order");
    else if (type === "acTL") {
      if (sawAnimationControl || compressed.length > 0 || length !== 8)
        throw invalid("Invalid PNG animation control");
      const animation = new BinaryReader(data, false, "png");
      const frames = animation.u32(0);
      const plays = animation.u32(4);
      if (frames === 0 || frames > 0x7fff_ffff || plays > 0x7fff_ffff)
        throw invalid("Invalid PNG animation control");
      sawAnimationControl = true;
      unsupportedReason ??=
        "Animated PNG comparison is unsupported. Supply a static PNG of the frame to compare.";
    } else if (type === "tRNS") {
      if (sawTransparency || compressed.length > 0)
        throw invalid("Invalid PNG transparency order");
      sawTransparency = true;
      if (header.colorType === 0 && data.length === 2) {
        const gray =
          new BinaryReader(data, false, "png").u16(0) &
          ((1 << header.bitDepth) - 1);
        transparentColor = [gray, gray, gray];
      } else if (header.colorType === 2 && data.length === 6) {
        const sampleMask = (1 << header.bitDepth) - 1;
        const transparency = new BinaryReader(data, false, "png");
        transparentColor = [
          transparency.u16(0),
          transparency.u16(2),
          transparency.u16(4),
        ].map((value) => value & sampleMask);
      } else if (
        header.colorType === 3 &&
        palette !== undefined &&
        data.length > 0 &&
        data.length <= palette.length / 3
      ) {
        paletteAlpha = data;
      } else {
        throw invalid("Unsupported PNG transparency");
      }
    } else if (type === "PLTE") {
      if (
        palette !== undefined ||
        sawTransparency ||
        compressed.length > 0 ||
        length === 0 ||
        length > 768 ||
        length % 3 !== 0 ||
        (header.colorType === 3 && length / 3 > 2 ** header.bitDepth) ||
        (header.colorType !== 2 &&
          header.colorType !== 3 &&
          header.colorType !== 6)
      )
        throw invalid("Invalid PNG palette");
      palette = data;
    } else if (type === "IDAT") {
      if (imageDataEnded) throw invalid("Nonconsecutive PNG image data");
      compressed.push(data);
      compressedBytes += data.length;
    } else if (type === "IEND") {
      if (length !== 0 || nextOffset !== bytes.length)
        throw invalid("Invalid PNG end chunk");
      sawEnd = true;
      break;
    } else if (/^[A-Z]/u.test(type)) {
      unsupportedReason ??= `Unsupported critical PNG chunk ${type}.`;
    }
    offset = nextOffset;
  }
  if (header === undefined || !sawEnd || compressed.length === 0)
    throw invalid("Incomplete PNG");
  let indexed: IndexedPng | undefined;
  if (header.colorType === 3) {
    if (palette === undefined) throw invalid("Missing PNG palette");
    indexed = { bitDepth: header.bitDepth, palette, alpha: paletteAlpha };
  }
  if (unsupportedReason !== undefined)
    throw unsupportedTarget(
      "compare_web_screenshots",
      field,
      "png",
      unsupportedReason,
    );
  if (
    (indexed === undefined && header.bitDepth !== 8) ||
    header.interlaceMethod !== 0
  )
    throw unsupportedTarget(
      "compare_web_screenshots",
      field,
      "png",
      "PNG encoding is not supported for pixel comparison.",
    );
  const pixels = BigInt(header.width) * BigInt(header.height);
  const colorSamples = header.colorType === 2 || header.colorType === 6 ? 3 : 1;
  const channels = colorSamples + ((header.colorType & 4) === 0 ? 0 : 1);
  const rowBytes = Math.ceil((header.width * channels * header.bitDepth) / 8);
  const expectedRawBytes = BigInt(rowBytes + 1) * BigInt(header.height);
  return {
    field,
    bytes,
    width: header.width,
    height: header.height,
    channels,
    rowBytes,
    indexed,
    compressed,
    compressedBytes,
    transparentColor,
    expectedRawBytes,
    rgbaBytes: pixels * 4n,
  };
};

const readScanlines = (plan: ParsedPng): Buffer => {
  const expected = Number(plan.expectedRawBytes);
  const compressed =
    plan.compressed.length === 1
      ? plan.compressed[0]!
      : Buffer.concat(plan.compressed, plan.compressedBytes);
  const raw = inflatePng(compressed, expected + 1, plan.field);
  if (raw.byteLength !== expected)
    throw new InvalidPngError(plan.field, "Unexpected PNG size");
  return raw;
};

const readSamples = (
  plan: ParsedPng,
  lifetime: "retained" | "temporary",
  raw = readScanlines(plan),
): Buffer => {
  const samples =
    plan.channels === 4 && lifetime === "retained"
      ? Buffer.alloc(Number(plan.rgbaBytes))
      : raw.subarray(0, raw.length - plan.height);
  unfilter(raw, samples, plan);
  return samples;
};

const paletteColorAt = (
  colors: Uint32Array,
  index: number,
  field: PngField,
): number => {
  const color = colors[index];
  if (color === undefined)
    throw new InvalidPngError(field, "Invalid PNG palette index");
  return color;
};

const inspectPaletteSamples = (
  samples: Buffer,
  { field, width, rowBytes }: ParsedPng,
  indexed: IndexedPng,
) => {
  const { bitDepth } = indexed;
  const lastByteBits = width * bitDepth - (rowBytes - 1) * 8;
  const longestPrefixBits = new Uint8Array(256);
  for (let row = 0; row < samples.length; row += rowBytes) {
    const last = row + rowBytes - 1;
    for (let i = row; i < last; i++) longestPrefixBits[samples[i]!] = 8;
    const byte = samples[last]!;
    longestPrefixBits[byte] = Math.max(longestPrefixBits[byte]!, lastByteBits);
  }

  const colors = paletteColors(indexed);
  const mask = (1 << bitDepth) - 1;
  const first = colors[samples[0]! >>> (8 - bitDepth)];
  let oneColour = true;
  for (let byte = 0; byte < longestPrefixBits.length; byte++) {
    for (let bit = 0; bit < longestPrefixBits[byte]!; bit += bitDepth) {
      const index = (byte >>> (8 - bit - bitDepth)) & mask;
      if (paletteColorAt(colors, index, field) !== first) oneColour = false;
    }
  }
  return { oneColour };
};

const partialPalette = ({ indexed }: ParsedPng) =>
  indexed !== undefined && indexed.palette.length / 3 < 2 ** indexed.bitDepth
    ? indexed
    : undefined;

const validatePngPixels = (plan: ParsedPng): void => {
  const indexed = partialPalette(plan);
  if (indexed !== undefined) {
    inspectPaletteSamples(readSamples(plan, "temporary"), plan, indexed);
    return;
  }
  unfilter(readScanlines(plan), undefined, plan);
};

const expandPng = (plan: ParsedPng, samples: Buffer): DecodedPng => ({
  width: plan.width,
  height: plan.height,
  rgba:
    plan.indexed === undefined
      ? expandRgba(samples, plan.channels, plan.transparentColor)
      : expandPalette(samples, plan, plan.indexed),
});

const decodePngPair = (
  before: ParsedPng,
  after: ParsedPng,
  canRetainScanlines: boolean,
) => {
  const sameFormat = samePixelFormat(before, after);
  if (before === after || (sameFormat && sameImageData(before, after))) {
    validatePngPixels(before);
    return undefined;
  }
  let first: Buffer | undefined;
  let second: Buffer | undefined;
  if (sameFormat && canRetainScanlines) {
    const indexed = partialPalette(before);
    if (indexed !== undefined) {
      const left = readSamples(before, "temporary");
      inspectPaletteSamples(left, before, indexed);
      const right = readSamples(after, "temporary");
      if (left.equals(right)) return undefined;
      return {
        before: expandPng(before, left),
        after: expandPng(after, right),
      };
    }
    first = readScanlines(before);
    unfilter(first, undefined, before);
    second = readScanlines(after);
    if (first.equals(second)) return undefined;
  }
  return {
    before: expandPng(before, readSamples(before, "retained", first)),
    after: expandPng(after, readSamples(after, "temporary", second)),
  };
};

const admitEncodedInputPair = (
  before: WebScreenshotArtifact,
  after: WebScreenshotArtifact,
  maximumBytes: number,
  regionMetadataBytes = 0n,
): void => {
  const sourceBytes =
    BigInt(before.bytes) + BigInt(after.bytes) + regionMetadataBytes;
  if (sourceBytes > BigInt(maximumBytes))
    throw pngWorkingMemoryError(
      sourceBytes,
      maximumBytes,
      null,
      null,
      regionMetadataBytes,
    );
};

const admitPngPair = (
  before: ParsedPng,
  after: ParsedPng,
  maximumBytes: number,
  regionMetadataBytes = 0n,
  outputs?: Pick<
    CompareWebScreenshotsInput,
    "region_cell_pixels" | "max_regions" | "include_diff_image"
  >,
): boolean => {
  const inputBytes =
    BigInt(before.bytes.byteLength + after.bytes.byteLength) +
    regionMetadataBytes;
  const estimate = (current: ParsedPng, retained: ParsedPng | undefined) => {
    const compressedBytes =
      current.compressed.length === 1 ? 0n : BigInt(current.compressedBytes);
    const separateRgba =
      current.channels !== 4 || retained === undefined ? current.rgbaBytes : 0n;
    const paletteBytes =
      current.indexed === undefined
        ? 0n
        : BigInt(current.indexed.palette.length / 3) * 4n;
    return (
      inputBytes +
      (retained?.rgbaBytes ?? 0n) +
      paletteBytes +
      compressedBytes +
      inflateBufferAllowance(current.expectedRawBytes) +
      separateRgba
    );
  };
  const outputBytes =
    outputs === undefined
      ? 0n
      : ChangedRegionGrid.bytesFor(
          before.width,
          before.height,
          outputs.region_cell_pixels,
        ) +
        BigInt(outputs.max_regions) * 256n +
        (outputs.include_diff_image
          ? 8n * BigInt(diffImageRawBytes(before.width, before.height)) + 65536n
          : 0n);
  const secondDecode = estimate(after, before);
  const estimateBytes = [
    estimate(before, undefined),
    secondDecode,
    outputBytes === 0n
      ? 0n
      : inputBytes +
        before.rgbaBytes +
        after.expectedRawBytes +
        (after.channels !== 4 ? after.rgbaBytes : 0n) +
        outputBytes,
  ].reduce((maximum, value) => (value > maximum ? value : maximum), 0n);
  if (estimateBytes > BigInt(maximumBytes))
    throw pngWorkingMemoryError(
      estimateBytes,
      maximumBytes,
      before,
      after,
      regionMetadataBytes,
    );
  return (
    secondDecode - before.rgbaBytes + before.expectedRawBytes <=
    BigInt(maximumBytes)
  );
};

const inflateBufferAllowance = (expectedRawBytes: bigint): bigint => {
  const chunkBytes = BigInt(PNG_INFLATE_CHUNK_BYTES);
  const maximumOutputBytes = expectedRawBytes + 1n;
  const roundUpToChunk = (bytes: bigint): bigint =>
    ((bytes + chunkBytes - 1n) / chunkBytes) * chunkBytes;

  const rejectedOutputChunks = roundUpToChunk(
    maximumOutputBytes + chunkBytes - 1n,
  );

  const returnedOutputChunks = roundUpToChunk(maximumOutputBytes);
  const scratchChunk =
    expectedRawBytes % chunkBytes === 0n ||
    maximumOutputBytes % chunkBytes === 0n
      ? chunkBytes
      : 0n;
  const concatenatedOutput =
    maximumOutputBytes > chunkBytes ? maximumOutputBytes : 0n;
  const returnedOutput =
    returnedOutputChunks + scratchChunk + concatenatedOutput;

  return rejectedOutputChunks > returnedOutput
    ? rejectedOutputChunks
    : returnedOutput;
};

const pngWorkingMemoryError = (
  estimateBytes: bigint,
  maximumBytes: number,
  before: Pick<ParsedPng, "width" | "height"> | null,
  after: Pick<ParsedPng, "width" | "height"> | null,
  regionMetadataBytes = 0n,
): AnalysisResourceConstraintError => {
  const estimate = before === null ? "at least" : "an estimated";
  const reason = `Screenshot comparison needs ${estimate} ${String(estimateBytes)} bytes of working memory, over the ${String(maximumBytes)}-byte budget.`;
  const reportedLimits = {
    boundary: "png-screenshot-comparison",
    estimated_working_memory_bytes: estimateBytes.toString(),
    maximum_working_memory_bytes: maximumBytes,
    ...(regionMetadataBytes === 0n
      ? {}
      : { estimated_region_metadata_bytes: regionMetadataBytes.toString() }),
    before_dimensions:
      before === null ? null : { width: before.width, height: before.height },
    after_dimensions:
      after === null ? null : { width: after.width, height: after.height },
  };
  if (estimateBytes > BigInt(SCREENSHOT_WORKING_MEMORY_BUDGET.maximum))
    return fixedCeilingConstraint(
      "compare_web_screenshots",
      "memory",
      reason,
      {
        name: "The screenshot comparison working-memory ceiling",
        kind: "bytes",
        limit: SCREENSHOT_WORKING_MEMORY_BUDGET.maximum,
        unit: "bytes",
        narrowing:
          regionMetadataBytes === 0n
            ? "Capture smaller screenshots or reduce their viewport dimensions."
            : "Capture smaller screenshots or compare fewer regions.",
      },
      { reportedLimits },
    );

  return new AnalysisResourceConstraintError(
    "compare_web_screenshots",
    "memory",
    reason,
    reportedLimits,
    {
      retryable: false,
      limit: parameterBudgetLimit(
        "max_working_memory_bytes",
        SCREENSHOT_WORKING_MEMORY_BUDGET,
        maximumBytes,
        before === null ? undefined : Number(estimateBytes),
      ),
    },
  );
};

const inflatePng = (
  compressed: Buffer,
  maxOutputLength: number,
  field: PngField,
): Buffer => {
  try {
    return inflateSync(compressed, {
      maxOutputLength,
      chunkSize: PNG_INFLATE_CHUNK_BYTES,
    });
  } catch (cause: unknown) {
    if (
      cause instanceof Error &&
      "code" in cause &&
      (cause.code === "Z_DATA_ERROR" ||
        cause.code === "Z_BUF_ERROR" ||
        cause.code === "Z_NEED_DICT" ||
        cause.code === "ERR_BUFFER_TOO_LARGE")
    )
      throw new InvalidPngError(field, "Invalid PNG image data", { cause });
    throw cause;
  }
};

const unfilter = (
  raw: Buffer,
  decoded: Buffer | undefined,
  {
    field,
    rowBytes,
    height,
    channels,
  }: Pick<ParsedPng, "field" | "rowBytes" | "height" | "channels">,
): void => {
  for (let row = 0; row < height; row += 1) {
    const rawOffset = row * (rowBytes + 1);
    const sourceOffset = rawOffset + 1;
    const outputOffset = row * rowBytes;
    const filter = raw[rawOffset]!;
    if (filter > 4) throw new InvalidPngError(field, "Unsupported PNG filter");
    if (decoded === undefined) continue;
    switch (filter) {
      case 0:
        raw.copy(decoded, outputOffset, sourceOffset, sourceOffset + rowBytes);
        break;
      case 1:
        for (let column = 0; column < rowBytes; column += 1) {
          const left =
            column >= channels
              ? (decoded[outputOffset + column - channels] ?? 0)
              : 0;
          decoded[outputOffset + column] =
            ((raw[sourceOffset + column] ?? 0) + left) & 0xff;
        }
        break;
      case 2:
        for (let column = 0; column < rowBytes; column += 1) {
          const above =
            row > 0 ? (decoded[outputOffset + column - rowBytes] ?? 0) : 0;
          decoded[outputOffset + column] =
            ((raw[sourceOffset + column] ?? 0) + above) & 0xff;
        }
        break;
      case 3:
        for (let column = 0; column < rowBytes; column += 1) {
          const left =
            column >= channels
              ? (decoded[outputOffset + column - channels] ?? 0)
              : 0;
          const above =
            row > 0 ? (decoded[outputOffset + column - rowBytes] ?? 0) : 0;
          decoded[outputOffset + column] =
            ((raw[sourceOffset + column] ?? 0) +
              Math.floor((left + above) / 2)) &
            0xff;
        }
        break;
      case 4:
        for (let column = 0; column < rowBytes; column += 1) {
          const left =
            column >= channels
              ? (decoded[outputOffset + column - channels] ?? 0)
              : 0;
          const above =
            row > 0 ? (decoded[outputOffset + column - rowBytes] ?? 0) : 0;
          const upperLeft =
            row > 0 && column >= channels
              ? (decoded[outputOffset + column - rowBytes - channels] ?? 0)
              : 0;
          decoded[outputOffset + column] =
            ((raw[sourceOffset + column] ?? 0) +
              paeth(left, above, upperLeft)) &
            0xff;
        }
        break;
    }
  }
};

const paletteColors = ({ palette, alpha }: IndexedPng): Uint32Array => {
  const colors = new Uint32Array(palette.length / 3);
  const channels = new Uint8Array(colors.buffer);
  for (let index = 0; index < colors.length; index += 1) {
    channels[index * 4] = palette[index * 3]!;
    channels[index * 4 + 1] = palette[index * 3 + 1]!;
    channels[index * 4 + 2] = palette[index * 3 + 2]!;
    channels[index * 4 + 3] = alpha?.[index] ?? 255;
  }
  return colors;
};

const expandPalette = (
  samples: Buffer,
  { field, width, rowBytes, rgbaBytes }: ParsedPng,
  indexed: IndexedPng,
): Buffer => {
  const { bitDepth } = indexed;
  const colors = paletteColors(indexed);
  const pixels = new Uint32Array(Number(rgbaBytes) / 4);
  if (bitDepth === 8) {
    for (let i = 0; i < samples.length; i++)
      pixels[i] = paletteColorAt(colors, samples[i]!, field);
  } else {
    const mask = (1 << bitDepth) - 1;
    let target = 0;
    for (let row = 0; row < samples.length; row += rowBytes) {
      const end = target + width;
      for (let i = row; i < row + rowBytes; i++) {
        const byte = samples[i]!;
        for (
          let shift = 8 - bitDepth;
          shift >= 0 && target < end;
          shift -= bitDepth
        ) {
          const index = (byte >>> shift) & mask;
          pixels[target++] = paletteColorAt(colors, index, field);
        }
      }
    }
  }
  return Buffer.from(pixels.buffer);
};

const expandRgba = (
  decoded: Buffer,
  channels: number,
  transparentColor: readonly number[] | undefined,
): Buffer => {
  if (channels === 4) return decoded;
  const rgba = Buffer.alloc((decoded.length / channels) * 4);
  if (channels < 3) {
    for (
      let source = 0, target = 0;
      source < decoded.length;
      source += channels, target += 4
    ) {
      const gray = decoded[source]!;
      rgba[target] = gray;
      rgba[target + 1] = gray;
      rgba[target + 2] = gray;
      rgba[target + 3] =
        channels === 2
          ? decoded[source + 1]!
          : gray === transparentColor?.[0]
            ? 0
            : 255;
    }
    return rgba;
  }
  for (
    let source = 0, target = 0;
    source < decoded.length;
    source += 3, target += 4
  ) {
    const red = decoded[source]!;
    const green = decoded[source + 1]!;
    const blue = decoded[source + 2]!;
    rgba[target] = red;
    rgba[target + 1] = green;
    rgba[target + 2] = blue;
    rgba[target + 3] =
      transparentColor !== undefined &&
      red === transparentColor[0] &&
      green === transparentColor[1] &&
      blue === transparentColor[2]
        ? 0
        : 255;
  }
  return rgba;
};

const paeth = (left: number, above: number, upperLeft: number): number => {
  const prediction = left + above - upperLeft;
  const leftDistance = Math.abs(prediction - left);
  const aboveDistance = Math.abs(prediction - above);
  const upperLeftDistance = Math.abs(prediction - upperLeft);
  return leftDistance <= aboveDistance && leftDistance <= upperLeftDistance
    ? left
    : aboveDistance <= upperLeftDistance
      ? above
      : upperLeft;
};

const dimensions = ({ width, height }: ParsedPng) => ({ width, height });

const limitations = (): string[] => [
  "Pixel comparison does not perform OCR, semantic layout analysis, or perceptual color correction.",
  "Static, non-interlaced PNGs can use 8-bit grayscale or RGB with optional alpha, or 1-, 2-, 4- or 8-bit palette indexes.",
  "PNG tRNS is accepted only as a two-byte grayscale or six-byte RGB color key, or as one or more alpha values up to the palette size. On grayscale with alpha or RGBA, or with another length, tRNS is rejected.",
];
