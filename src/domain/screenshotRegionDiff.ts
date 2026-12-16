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

type ScreenshotPixelObserver = (
  x: number,
  y: number,
  changed: boolean,
  offset: number,
) => void;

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

// Reserve input and result records with a fixed-shape representation estimate.
// The PNG owner includes this reservation in its existing memory allowance.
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

/** Compare already-decoded, admitted equal-sized images without cropping buffers. */
export const compareScreenshotRegions = (
  before: ScreenshotPixels,
  after: ScreenshotPixels,
  threshold: number,
  regions?: readonly WebScreenshotRegion[],
  observePixel?: ScreenshotPixelObserver,
) => {
  const full = compareRegion(
    before,
    after,
    threshold,
    fullImageRegion(before),
    observePixel,
  );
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

const compareRegion = (
  before: ScreenshotPixels,
  after: ScreenshotPixels,
  threshold: number,
  region: WebScreenshotRegion,
  observePixel?: ScreenshotPixelObserver,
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
  // An observer still needs every pixel, including unchanged ones.
  const skip = left === right && observePixel === undefined;
  const endY = region.y + (skip ? 0 : region.height);
  for (let y = region.y; y < endY; y += 1) {
    for (let x = region.x; x < region.x + region.width; x += 1) {
      const offset = (y * before.width + x) * 4;
      const red = Math.abs(left[offset]! - right[offset]!);
      const green = Math.abs(left[offset + 1]! - right[offset + 1]!);
      const blue = Math.abs(left[offset + 2]! - right[offset + 2]!);
      const alpha = Math.abs(left[offset + 3]! - right[offset + 3]!);
      const delta = Math.max(red, green, blue, alpha);
      totalDelta += red + green + blue + alpha;
      maximumDelta = Math.max(maximumDelta, delta);
      const changed = delta > threshold;
      observePixel?.(x, y, changed, offset);
      if (changed) {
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
