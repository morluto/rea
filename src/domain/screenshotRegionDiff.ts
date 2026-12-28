import { parameterBudgetLimit } from "./parameterBudget.js";

import type {
  WebScreenshotRegion,
  WebScreenshotRegionDiff,
} from "./screenshotRegion.js";
import {
  containsScreenshotRegion,
  SCREENSHOT_REGION_PIXEL_VISIT_BUDGET,
} from "./screenshotRegion.js";
import { AnalysisInputError } from "./analysisErrorCore.js";
import { decodeLimit } from "./parseFailure.js";
import { parseLimitConstraint } from "./parseFailureAnalysisError.js";

type ChangedPixelObserver = (x: number, y: number) => void;

interface ScreenshotDimensions {
  readonly width: number;
  readonly height: number;
}
interface ScreenshotPixels extends ScreenshotDimensions {
  readonly rgba: Buffer;
}

const fullImageRegion = ({ width, height }: ScreenshotDimensions) => ({
  x: 0,
  y: 0,
  width,
  height,
});

const SCREENSHOT_REGION_METADATA_BYTES = 1024n;

export const estimateScreenshotRegionBytes = (
  regions: readonly WebScreenshotRegion[],
): bigint => BigInt(regions.length) * SCREENSHOT_REGION_METADATA_BYTES;

export const admitScreenshotRegions = (
  beforePlan: ScreenshotDimensions,
  afterPlan: ScreenshotDimensions,
  regions: readonly WebScreenshotRegion[],
  maxPixelVisits: number,
): void => {
  let regionPixelVisits = 0n;
  const images = [
    ["before", fullImageRegion(beforePlan)],
    ["after", fullImageRegion(afterPlan)],
  ] as const;
  for (const [index, region] of regions.entries()) {
    for (const [field, image] of images)
      if (!containsScreenshotRegion(image, region))
        throw new AnalysisInputError("compare_web_screenshots", undefined, [
          {
            path: ["regions", index],
            reason: "out_of_range",
            message: `Region must fit within the ${field} PNG dimensions (${String(image.width)} x ${String(image.height)}).`,
          },
        ]);
    regionPixelVisits += BigInt(region.width) * BigInt(region.height);
  }
  if (
    beforePlan.width === afterPlan.width &&
    beforePlan.height === afterPlan.height &&
    regionPixelVisits > BigInt(maxPixelVisits)
  ) {
    const required =
      regionPixelVisits <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(regionPixelVisits)
        : regionPixelVisits;
    throw parseLimitConstraint(
      "compare_web_screenshots",
      "cpu",
      decodeLimit(
        "png",
        "Selected screenshot regions exceed the pixel-comparison work budget.",
        { name: "png-screenshot-regions", maximum: maxPixelVisits, required },
      ),
      {
        limit: parameterBudgetLimit(
          "max_region_pixel_visits",
          SCREENSHOT_REGION_PIXEL_VISIT_BUDGET,
          maxPixelVisits,
          required,
        ),
      },
    );
  }
};

const identicalMetrics = ({ width, height }: ScreenshotDimensions) => ({
  status: "identical" as const,
  compared_pixels: width * height,
  maximum_channel_delta: 0,
  mean_absolute_channel_delta: 0,
  changed_pixels: 0 as const,
  changed_ratio: 0 as const,
  changed_bounds: null,
});

export const identicalScreenshotRegions = (
  image: ScreenshotDimensions,
  regions?: readonly WebScreenshotRegion[],
) => ({
  ...identicalMetrics(image),
  ...(regions === undefined
    ? {}
    : {
        region_diffs: regions.map((region) => ({
          region,
          ...identicalMetrics(region),
        })),
      }),
});

export const compareScreenshotRegions = (
  before: ScreenshotPixels,
  after: ScreenshotPixels,
  threshold: number,
  regions?: readonly WebScreenshotRegion[],
  onChangedPixel?: ChangedPixelObserver,
) => {
  if (before.rgba === after.rgba)
    return identicalScreenshotRegions(before, regions);
  const full = compareRegion(
    before,
    after,
    threshold,
    fullImageRegion(before),
    onChangedPixel,
  );
  if (full.maximum_channel_delta === 0)
    return identicalScreenshotRegions(before, regions);
  const { region: _region, ...metrics } = full;
  const context = {
    ...metrics,
    ...(regions === undefined
      ? {}
      : {
          region_diffs: regions.map((region) =>
            compareRegion(before, after, threshold, region),
          ),
        }),
  };
  if (full.changed_bounds === null)
    return {
      ...context,
      status: "identical" as const,
      changed_pixels: 0 as const,
      changed_ratio: 0 as const,
      changed_bounds: null,
    };
  return {
    ...context,
    status: "different" as const,
    changed_bounds: full.changed_bounds,
  };
};

const BLOCK_BYTES = 128 * 4;

const compareRegion = (
  before: ScreenshotPixels,
  after: ScreenshotPixels,
  threshold: number,
  region: WebScreenshotRegion,
  onChangedPixel?: ChangedPixelObserver,
): WebScreenshotRegionDiff => {
  let changedPixels = 0;
  let maximumDelta = 0;
  let totalDelta = 0;
  let minX = region.x + region.width;
  let minY = region.y + region.height;
  let maxX = -1;
  let maxY = -1;
  const left = before.rgba;
  const right = after.rgba;
  const matches = (start: number, end: number) =>
    left.compare(right, start, end, start, end) === 0;
  const endX = region.x + region.width;
  const endY = region.y + region.height;
  for (let y = region.y; y < endY; y += 1) {
    const row = y * before.width;
    let start = (row + region.x) * 4;
    let end = (row + endX) * 4;
    if (matches(start, end)) continue;
    while (end - start > BLOCK_BYTES && matches(start, start + BLOCK_BYTES))
      start += BLOCK_BYTES;
    while (end - start > BLOCK_BYTES && matches(end - BLOCK_BYTES, end))
      end -= BLOCK_BYTES;
    for (
      let x = start / 4 - row, offset = start;
      offset < end;
      x += 1, offset += 4
    ) {
      const red = Math.abs(left[offset]! - right[offset]!);
      const green = Math.abs(left[offset + 1]! - right[offset + 1]!);
      const blue = Math.abs(left[offset + 2]! - right[offset + 2]!);
      const alpha = Math.abs(left[offset + 3]! - right[offset + 3]!);
      const delta = Math.max(red, green, blue, alpha);
      totalDelta += red + green + blue + alpha;
      maximumDelta = Math.max(maximumDelta, delta);
      if (delta > threshold) {
        onChangedPixel?.(x, y);
        changedPixels += 1;
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }
  }
  const pixels = region.width * region.height;
  return {
    region,
    status: changedPixels === 0 ? "identical" : "different",
    compared_pixels: pixels,
    maximum_channel_delta: maximumDelta,
    mean_absolute_channel_delta: totalDelta / (pixels * 4),
    changed_pixels: changedPixels,
    changed_ratio: changedPixels / pixels,
    changed_bounds:
      changedPixels === 0
        ? null
        : {
            x: minX,
            y: minY,
            width: maxX - minX + 1,
            height: maxY - minY + 1,
          },
  };
};
