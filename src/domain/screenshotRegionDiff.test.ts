import { deflateSync } from "node:zlib";
import { pngFromIdat } from "../../tests/fixtures/pngChunk.js";

import { describe, expect, it } from "vitest";

import { compareScreenshotRegions } from "./screenshotRegionDiff.js";
import { comparePngScreenshots } from "./pngVisualDiff.js";
import {
  AnalysisResourceConstraintError,
  AnalysisInputError,
} from "./analysisErrorCore.js";
import {
  compareWebScreenshotsInputSchema,
  createWebScreenshotArtifact,
  webScreenshotDiffSchema,
} from "./webScreenshot.js";

describe("PNG spatial diff", () => {
  it("preserves selected-row metrics and reports changed pixels in row order", () => {
    const before = { width: 4, height: 4, rgba: Buffer.alloc(64) };
    const after = { ...before, rgba: Buffer.from(before.rgba) };
    after.rgba[(1 * 4 + 1) * 4 + 2] = 8;
    after.rgba[(2 * 4 + 3) * 4] = 20;
    after.rgba[(3 * 4 + 2) * 4 + 3] = 25;
    const region = { x: 1, y: 1, width: 2, height: 3 };
    const visits: [number, number][] = [];
    const result = compareScreenshotRegions(
      before,
      after,
      10,
      [region],
      (x, y) => visits.push([x, y]),
    );
    expect(visits).toEqual([
      [3, 2],
      [2, 3],
    ]);
    expect(result).toMatchObject({
      changed_pixels: 2,
      changed_bounds: { x: 2, y: 2, width: 2, height: 2 },
      mean_absolute_channel_delta: 53 / 64,
      region_diffs: [
        {
          compared_pixels: 6,
          changed_pixels: 1,
          maximum_channel_delta: 25,
          mean_absolute_channel_delta: 33 / 24,
          changed_bounds: { x: 2, y: 3, width: 1, height: 1 },
        },
      ],
    });
  });

  it("keeps raw deltas and observer order across wide offset rows", () => {
    const width = 515;
    const before = { width, height: 2, rgba: Buffer.alloc(width * 8) };
    const after = { ...before, rgba: Buffer.from(before.rgba) };
    after.rgba[127 * 4 + 3] = 5;
    after.rgba[128 * 4] = 11;
    after.rgba[514 * 4 + 1] = 12;
    after.rgba[(width + 129) * 4 + 2] = 13;
    after.rgba[(width + 385) * 4 + 3] = 14;
    const region = { x: 1, y: 0, width: 513, height: 2 };
    const visits: number[][] = [];
    const result = compareScreenshotRegions(
      before,
      after,
      5,
      [region],
      (x, y) => visits.push([x, y]),
    );
    expect(visits).toEqual([
      [128, 0],
      [514, 0],
      [129, 1],
      [385, 1],
    ]);
    expect(result).toMatchObject({
      changed_pixels: 4,
      mean_absolute_channel_delta: 55 / (width * 8),
      region_diffs: [
        {
          changed_pixels: 3,
          changed_bounds: { x: 128, y: 0, width: 258, height: 2 },
          maximum_channel_delta: 14,
          mean_absolute_channel_delta: 43 / (513 * 8),
        },
      ],
    });
  });

  it.each(["same bytes", "same pixels in RGB"])(
    "preserves full-image and overlapping-region metrics for %s",
    (encoding) => {
      const before = artifact(
        3,
        2,
        Array.from({ length: 6 }, () => [10, 20, 30, 255]).flat(),
      );
      const after =
        encoding === "same bytes"
          ? before
          : createWebScreenshotArtifact(
              pngFromIdat(
                3,
                2,
                2,
                deflateSync(
                  Buffer.from([
                    0, 10, 20, 30, 10, 20, 30, 10, 20, 30, 0, 10, 20, 30, 10,
                    20, 30, 10, 20, 30,
                  ]),
                ),
              ),
            );
      const regions = [
        { x: 0, y: 0, width: 3, height: 2 },
        { x: 1, y: 1, width: 2, height: 1 },
        { x: 1, y: 1, width: 2, height: 1 },
      ];
      const result = comparePngScreenshots(
        compareWebScreenshotsInputSchema.parse({
          before,
          after,
          regions,
          include_diff_image: true,
        }),
      );
      expect(result).toMatchObject({
        status: "identical",
        compared_pixels: 6,
        changed_pixels: 0,
        changed_ratio: 0,
        maximum_channel_delta: 0,
        mean_absolute_channel_delta: 0,
        changed_bounds: null,
      });
      expect(result).not.toHaveProperty("diff_image");
      expect(result.region_diffs).toEqual(
        regions.map((region) => ({
          region,
          status: "identical",
          compared_pixels: region.width * region.height,
          changed_pixels: 0,
          changed_ratio: 0,
          maximum_channel_delta: 0,
          mean_absolute_channel_delta: 0,
          changed_bounds: null,
        })),
      );
    },
  );

  it("locates disjoint changes and compares overlapping and unchanged regions independently", () => {
    const pixels = Array.from({ length: 24 }, () => [0, 0, 0, 255]).flat();
    const changed = [...pixels];
    changed[(1 * 6 + 2) * 4] = 30;
    changed[(3 * 6 + 5) * 4 + 3] = 0;
    const regions = [
      { x: 1, y: 1, width: 3, height: 2 },
      { x: 2, y: 1, width: 4, height: 3 },
      { x: 0, y: 0, width: 2, height: 1 },
    ];
    const result = comparePngScreenshots(
      compareWebScreenshotsInputSchema.parse({
        before: artifact(6, 4, pixels),
        after: artifact(6, 4, changed),
        regions,
      }),
    );
    expect(result).toMatchObject({
      changed_pixels: 2,
      compared_pixels: 24,
      changed_bounds: { x: 2, y: 1, width: 4, height: 3 },
      region_diffs: [
        {
          region: regions[0],
          status: "different",
          compared_pixels: 6,
          changed_pixels: 1,
          changed_ratio: 1 / 6,
          maximum_channel_delta: 30,
          mean_absolute_channel_delta: 30 / 24,
          changed_bounds: { x: 2, y: 1, width: 1, height: 1 },
        },
        {
          region: regions[1],
          compared_pixels: 12,
          changed_pixels: 2,
          changed_ratio: 2 / 12,
          maximum_channel_delta: 255,
          mean_absolute_channel_delta: 285 / 48,
          changed_bounds: { x: 2, y: 1, width: 4, height: 3 },
        },
        {
          region: regions[2],
          status: "identical",
          changed_pixels: 0,
          changed_bounds: null,
        },
      ],
    });
    expect(webScreenshotDiffSchema.safeParse(result).success).toBe(true);
    expect(
      webScreenshotDiffSchema.safeParse({ ...result, changed_bounds: null })
        .success,
    ).toBe(false);
    expect(
      webScreenshotDiffSchema.safeParse({
        ...result,
        region_diffs: [
          {
            ...result.region_diffs?.[0],
            changed_bounds: { x: 0, y: 0, width: 1, height: 1 },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("applies the strict channel threshold to bounds, keeping raw channel metrics", () => {
    const before = artifact(2, 1, [0, 0, 0, 255, 0, 0, 0, 255]);
    const after = artifact(2, 1, [10, 2, 4, 247, 0, 11, 3, 249]);
    const regions = [{ x: 0, y: 0, width: 1, height: 1 }];
    expect(
      comparePngScreenshots(
        compareWebScreenshotsInputSchema.parse({
          before,
          after,
          channel_threshold: 10,
          regions,
        }),
      ),
    ).toMatchObject({
      changed_pixels: 1,
      changed_bounds: { x: 1, y: 0, width: 1, height: 1 },
      maximum_channel_delta: 11,
      mean_absolute_channel_delta: 5.5,
      changed_regions: {
        total: 1,
        items: [{ x: 1, y: 0, width: 1, height: 1, changed_pixels: 1 }],
      },
      region_diffs: [
        {
          status: "identical",
          changed_bounds: null,
          maximum_channel_delta: 10,
          mean_absolute_channel_delta: 6,
        },
      ],
    });
    expect(
      comparePngScreenshots(
        compareWebScreenshotsInputSchema.parse({
          before,
          after,
          channel_threshold: 255,
        }),
      ),
    ).toMatchObject({ status: "identical", changed_bounds: null });
  });

  it("keeps dimension mismatch unknown even for regions inside both images", () => {
    const before = artifact(1, 1, [0, 0, 0, 255]);
    const after = artifact(2, 1, [0, 0, 0, 255, 0, 0, 0, 255]);
    const result = comparePngScreenshots(
      compareWebScreenshotsInputSchema.parse({
        before,
        after,
        regions: [{ x: 0, y: 0, width: 1, height: 1 }],
      }),
    );
    expect(result).toMatchObject({
      status: "dimension_mismatch",
      changed_bounds: null,
      region_diffs: null,
    });
    expect(webScreenshotDiffSchema.safeParse(result).success).toBe(true);
  });
});

describe("spatial result consistency", () => {
  const result = () =>
    comparePngScreenshots(
      compareWebScreenshotsInputSchema.parse({
        before: artifact(3, 1, [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]),
        after: artifact(3, 1, [30, 0, 0, 255, 30, 0, 0, 255, 0, 0, 0, 255]),
        regions: [{ x: 0, y: 0, width: 3, height: 1 }],
      }),
    );

  it.each([
    {
      status: "identical",
      changed_pixels: 0,
      changed_ratio: 0,
      changed_bounds: null,
    },
    { status: "different", changed_pixels: 1, changed_ratio: 1 / 3 },
  ])("rejects a region count exceeding the $status whole image", (whole) => {
    const parsed = webScreenshotDiffSchema.safeParse({ ...result(), ...whole });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: ["region_diffs", 0] }),
      ]),
    );
  });

  it("rejects regional bounds inside the region but outside whole-image bounds", () => {
    const diff = result();
    const parsed = webScreenshotDiffSchema.safeParse({
      ...diff,
      region_diffs: diff.region_diffs?.map((region) => ({
        ...region,
        changed_bounds: { x: 1, y: 0, width: 2, height: 1 },
      })),
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: ["region_diffs", 0] }),
      ]),
    );
  });

  it("accepts independently counted duplicate regions and missing historical bounds", () => {
    const diff = result();
    const overlapping = {
      ...diff,
      region_diffs: [
        ...(diff.region_diffs ?? []),
        ...(diff.region_diffs ?? []),
      ],
    };
    expect(webScreenshotDiffSchema.parse(overlapping)).toEqual(overlapping);
    const { changed_bounds: _bounds, ...historical } = overlapping;
    expect(webScreenshotDiffSchema.parse(historical)).toEqual(historical);
  });
});

describe("historical screenshot results", () => {
  it.each([
    {
      status: "identical",
      compared_pixels: 2,
      changed_pixels: 0,
      changed_ratio: 0,
      maximum_channel_delta: 0,
      mean_absolute_channel_delta: 0,
    },
    {
      status: "different",
      compared_pixels: 2,
      changed_pixels: 1,
      changed_ratio: 0.5,
      maximum_channel_delta: 24,
      mean_absolute_channel_delta: 3,
    },
    {
      status: "dimension_mismatch",
      compared_pixels: 0,
      changed_pixels: null,
      changed_ratio: null,
      maximum_channel_delta: null,
      mean_absolute_channel_delta: null,
    },
  ])("preserves missing spatial evidence for $status", (metrics) => {
    const historical = {
      before: { width: 2, height: 1 },
      after: {
        width: metrics.status === "dimension_mismatch" ? 1 : 2,
        height: 1,
      },
      channel_threshold: 0,
      limitations: [],
      ...metrics,
    };
    const parsed = webScreenshotDiffSchema.parse(historical);
    expect(parsed).toEqual(historical);
    expect(parsed).not.toHaveProperty("changed_bounds");
    expect(parsed).not.toHaveProperty("region_diffs");
  });
});

describe("PNG region admission", () => {
  it("honors the selected regional work budget and counts overlaps independently", () => {
    const image = artifact(
      4,
      4,
      Array.from({ length: 16 }, () => [0, 0, 0, 255]).flat(),
    );
    const region = { x: 0, y: 0, width: 4, height: 4 };
    const input = compareWebScreenshotsInputSchema.parse({
      before: image,
      after: image,
      regions: [region],
      max_region_pixel_visits: 15,
    });
    expect(() => comparePngScreenshots(input)).toThrow(
      AnalysisResourceConstraintError,
    );
    try {
      comparePngScreenshots(input);
    } catch (error) {
      expect(error).toMatchObject({
        limit: {
          control_kind: "parameter",
          parameter: "max_region_pixel_visits",
          effective_value: 15,
          required_value: 16,
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
          default_value: 64 * 1024 * 1024,
        },
      });
    }
    expect(
      compareWebScreenshotsInputSchema.parse({
        before: image,
        after: image,
        regions: [region],
      }),
    ).not.toHaveProperty("max_region_pixel_visits");
    const admitted = comparePngScreenshots({
      ...input,
      max_region_pixel_visits: 16,
    });
    expect(admitted).toEqual(
      comparePngScreenshots({ ...input, max_region_pixel_visits: undefined }),
    );
    expect(() =>
      comparePngScreenshots({
        ...input,
        regions: [region, region],
        max_region_pixel_visits: 31,
      }),
    ).toThrow(AnalysisResourceConstraintError);
    const overlapping = comparePngScreenshots({
      ...input,
      regions: [region, region],
      max_region_pixel_visits: 32,
    });
    expect(overlapping.region_diffs).toEqual([
      admitted.region_diffs?.[0],
      admitted.region_diffs?.[0],
    ]);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid work budget %s",
    (budget) => {
      const image = artifact(1, 1, [0, 0, 0, 255]);
      expect(
        compareWebScreenshotsInputSchema.safeParse({
          before: image,
          after: image,
          max_region_pixel_visits: budget,
        }).success,
      ).toBe(false);
    },
  );

  it("keeps 1,025 tiny regions when processing memory and work fit", () => {
    const image = artifact(1, 1, [0, 0, 0, 255]);
    const region = { x: 0, y: 0, width: 1, height: 1 };
    const input = compareWebScreenshotsInputSchema.parse({
      before: image,
      after: image,
      regions: Array.from({ length: 1025 }, () => region),
    });
    expect(comparePngScreenshots(input).region_diffs).toHaveLength(1025);
  });

  it("counts region records with PNG memory before inflating either image", () => {
    const image = createWebScreenshotArtifact(headerOnlyPng(8192, 2729));
    const input = compareWebScreenshotsInputSchema.parse({
      before: image,
      after: image,
    });
    expect(() => comparePngScreenshots(input)).toThrow(TypeError);
    expect(() =>
      comparePngScreenshots({
        ...input,
        regions: Array.from({ length: 1025 }, () => ({
          x: 0,
          y: 0,
          width: 1,
          height: 1,
        })),
      }),
    ).toThrow(AnalysisResourceConstraintError);
  });

  it("rejects excess overlapping work before inflating image data", () => {
    const image = createWebScreenshotArtifact(headerOnlyPng(1024, 1024));
    const region = { x: 0, y: 0, width: 1024, height: 1024 };
    const input = compareWebScreenshotsInputSchema.parse({
      before: image,
      after: image,
      regions: Array.from({ length: 65 }, () => region),
    });
    expect(() => comparePngScreenshots(input)).toThrow(
      AnalysisResourceConstraintError,
    );
    expect(() =>
      comparePngScreenshots({ ...input, regions: input.regions?.slice(0, 64) }),
    ).toThrow(TypeError);
  });
});

describe("PNG region validation", () => {
  it.each([
    { x: -1, y: 0, width: 1, height: 1 },
    { x: 0.5, y: 0, width: 1, height: 1 },
    { x: 0, y: 0, width: 0, height: 1 },
    { x: 0, y: 0, width: 1, height: -1 },
    { x: Number.MAX_SAFE_INTEGER + 1, y: 0, width: 1, height: 1 },
    { x: 0, y: 0, width: 1, height: 1, unknown: true },
  ])("rejects malformed rectangle %j", (region) => {
    const before = artifact(1, 1, [0, 0, 0, 255]);
    expect(
      compareWebScreenshotsInputSchema.safeParse({
        before,
        after: before,
        regions: [region],
      }).success,
    ).toBe(false);
  });

  it.each([
    { x: 1, y: 0, width: 1, height: 1 },
    { x: 0, y: 1, width: 1, height: 1 },
    { x: 0, y: 0, width: Number.MAX_SAFE_INTEGER, height: 1 },
  ])("rejects out-of-bounds rectangle %j without clipping", (region) => {
    const before = artifact(1, 1, [0, 0, 0, 255]);
    expect(() =>
      comparePngScreenshots(
        compareWebScreenshotsInputSchema.parse({
          before,
          after: before,
          regions: [region],
        }),
      ),
    ).toThrow(AnalysisInputError);
  });
});

const artifact = (width: number, height: number, pixels: readonly number[]) =>
  createWebScreenshotArtifact(png(width, height, pixels));

const png = (
  width: number,
  height: number,
  pixels: readonly number[],
): Buffer => {
  const rows: number[] = [];
  for (let row = 0; row < height; row += 1)
    rows.push(0, ...pixels.slice(row * width * 4, (row + 1) * width * 4));
  return pngFromIdat(width, height, 6, deflateSync(Buffer.from(rows)));
};

const headerOnlyPng = (width: number, height: number): Buffer =>
  pngFromIdat(width, height, 6, deflateSync(Buffer.from([0])));
