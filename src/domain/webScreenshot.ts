import { z } from "zod";
import {
  webScreenshotRegionSchema,
  webScreenshotRegionsSchema,
  screenshotRegionPixelVisitBudgetSchema,
  webScreenshotRegionDiffSchema,
  validateScreenshotSpatialMetrics,
} from "./screenshotRegion.js";
import { utcDateTimeSchema } from "./offsetDateTime.js";

import {
  browserDiscoveryTimeoutSchema,
  webRuntimeCommandTimeoutSchema,
} from "./browserDeadline.js";
import { browserCompletenessSchema } from "./browserCompleteness.js";
import {
  browserAllowedFilePathsSchema,
  browserAllowedOriginsSchema,
  browserObservationEndpointSchema,
} from "./browserObservation.js";
import { browserVersionSchema } from "./browserObservationSchemas.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

/** Self-verifying inline PNG artifact for CLI/MCP parity. */
export const webScreenshotArtifactSchema = z
  .object({
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    bytes: z.int().min(1),
    media_type: z.literal("image/png"),
    data_base64: z.string(),
  })
  .superRefine((artifact, context) => {
    const bytes = decodeCanonicalBase64(artifact.data_base64);
    if (bytes === undefined) {
      context.addIssue({ code: "custom", message: "Invalid canonical base64" });
      return;
    }
    const sha256 = sha256Hex(bytes);
    if (bytes.byteLength !== artifact.bytes || sha256 !== artifact.sha256)
      context.addIssue({
        code: "custom",
        message: "Screenshot artifact digest or size mismatch",
      });
  });
export type WebScreenshotArtifact = z.infer<typeof webScreenshotArtifactSchema>;

/** Caller-selected CSS viewport and pixel density for one capture. */
export const webScreenshotViewportSchema = z.strictObject({
  width: z.int().positive().describe("Emulated viewport width in CSS pixels"),
  height: z.int().positive().describe("Emulated viewport height in CSS pixels"),
  device_scale_factor: z
    .number()
    .positive()
    .default(1)
    .describe("Device pixels per CSS pixel for the emulated viewport"),
});

/** Input for one read-only screenshot. */
export const captureWebScreenshotInputSchema = z.strictObject({
  cdp_endpoint: browserObservationEndpointSchema,
  allowed_origins: browserAllowedOriginsSchema,
  allowed_file_paths: browserAllowedFilePathsSchema,
  discovery_timeout_ms: browserDiscoveryTimeoutSchema,
  target_id: z.string().min(1),
  command_timeout_ms: webRuntimeCommandTimeoutSchema,
  full_page: z
    .boolean()
    .default(false)
    .describe(
      "Capture the page's whole layout instead of the visible viewport, up to 16,384 device pixels in each direction.",
    ),
  viewport: webScreenshotViewportSchema
    .optional()
    .describe(
      "Emulate this viewport size for the capture and clear the override afterwards. Omit to keep the browser's current size.",
    ),
});
export type CaptureWebScreenshotInput = z.infer<
  typeof captureWebScreenshotInputSchema
>;

/** Screenshot observation with embedded immutable artifact bytes. */
export const webScreenshotSchema = z.object({
  browser: browserVersionSchema,
  target: z.object({
    target_id: z.string(),
    url: z.string(),
    origin: z.string(),
  }),
  captured_at: utcDateTimeSchema,
  viewport: z.object({
    width: z.int().min(1),
    height: z.int().min(1),
  }),
  artifact: webScreenshotArtifactSchema,
  /**
   * The REA-local companion file named by a `file:` page URL, hashed after capture.
   * This does not prove the browser uses the same filesystem or loaded these bytes. Absent from
   * screenshots of HTTP(S) pages and from those recorded before it existed.
   */
  document_file: z
    .object({
      path: z.string().min(1),
      sha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/u)
        .nullable(),
      bytes: z.int().min(0).nullable(),
    })
    .optional(),
  /** Absent from screenshots recorded before capture settings existed. */
  settings: z
    .object({
      full_page: z.boolean(),
      viewport: z
        .object({
          width: z.int().positive(),
          height: z.int().positive(),
          device_scale_factor: z.number().positive(),
        })
        .nullable(),
    })
    .optional(),
  /** CSS size of the page layout and of the part captured, for full-page captures. */
  page: z
    .object({
      content: z.object({
        width: z.number().min(0),
        height: z.number().min(0),
      }),
      captured: z.object({
        width: z.number().positive(),
        height: z.number().positive(),
      }),
    })
    .nullable()
    .optional(),
  completeness: browserCompletenessSchema,
  limitations: z.array(z.string()),
});
export type WebScreenshot = z.infer<typeof webScreenshotSchema>;

/** Changed-region grouping used when a caller names none. */
export const DEFAULT_REGION_CELL_PIXELS = 16;
export const DEFAULT_MAX_REGIONS = 32;

/** Input for local pixel comparison of two screenshot artifacts. */
export const compareWebScreenshotsInputSchema = z.strictObject({
  before: webScreenshotArtifactSchema,
  after: webScreenshotArtifactSchema,
  channel_threshold: z.int().min(0).max(255).default(0),
  /** Side of the square cells that group changed pixels into regions. */
  region_cell_pixels: z
    .int()
    .min(4)
    .max(256)
    .default(DEFAULT_REGION_CELL_PIXELS),
  /** Most changed regions returned; the rest are counted as omitted. */
  max_regions: z.int().min(1).max(1024).default(DEFAULT_MAX_REGIONS),
  /** Also return a PNG with changed pixels in red. */
  include_diff_image: z.boolean().default(false),
  max_region_pixel_visits: screenshotRegionPixelVisitBudgetSchema.describe(
    "Maximum additional pixel comparisons across selected regions. Overlaps count independently. Defaults to 67108864; raise this per-call budget or select fewer/smaller regions after a work refusal.",
  ),
  regions: webScreenshotRegionsSchema
    .optional()
    .describe(
      "Rectangles in PNG pixels (not CSS pixels), fully inside both images. Results preserve request order; overlaps are compared independently.",
    ),
});
export type CompareWebScreenshotsInput = z.infer<
  typeof compareWebScreenshotsInputSchema
>;

/** Bounding box of one group of changed pixels, in pixels from the top left. */
export const webScreenshotChangedRegionSchema = z.object({
  x: z.int().min(0),
  y: z.int().min(0),
  width: z.int().min(1),
  height: z.int().min(1),
  changed_pixels: z.int().min(1),
});

/** Changed regions, largest box first, with a count of those not returned. */
export const webScreenshotChangedRegionsSchema = z
  .object({
    cell_pixels: z.int().min(1),
    total: z.int().min(1),
    omitted: z.int().min(0),
    items: z.array(webScreenshotChangedRegionSchema).min(1),
  })
  .refine(({ total, omitted, items }) => items.length + omitted === total, {
    message: "Returned and omitted regions must add up to the total",
  });
export type WebScreenshotChangedRegions = z.infer<
  typeof webScreenshotChangedRegionsSchema
>;

/** Value-only visual difference metrics; no OCR or image mutation. */
const webScreenshotDiffContextShape = {
  before: z.object({
    width: z.int().min(1),
    height: z.int().min(1),
  }),
  after: z.object({
    width: z.int().min(1),
    height: z.int().min(1),
  }),
  channel_threshold: z.int().min(0).max(255),
  limitations: z.array(z.string()),
};

// Historical results omit spatial fields. Preserve that omission rather than
// inventing null bounds (whose meaning depends on the comparison status).
// Current producers always emit bounds; per-region results have no legacy form.
export const webScreenshotDiffSchema = z
  .discriminatedUnion("status", [
    z.object({
      ...webScreenshotDiffContextShape,
      status: z.literal("identical"),
      changed_bounds: z.null().optional(),
      region_diffs: z.array(webScreenshotRegionDiffSchema).optional(),
      compared_pixels: z.int().positive(),
      changed_pixels: z.literal(0),
      changed_ratio: z.literal(0),
      maximum_channel_delta: z.int().min(0).max(255),
      mean_absolute_channel_delta: z.number().min(0).max(255),
    }),
    z.object({
      ...webScreenshotDiffContextShape,
      status: z.literal("different"),
      changed_bounds: webScreenshotRegionSchema.optional(),
      region_diffs: z.array(webScreenshotRegionDiffSchema).optional(),
      compared_pixels: z.int().positive(),
      changed_pixels: z.int().positive(),
      changed_ratio: z.number().positive().max(1),
      maximum_channel_delta: z.int().positive().max(255),
      mean_absolute_channel_delta: z.number().positive().max(255),
      changed_regions: webScreenshotChangedRegionsSchema.optional(),
      diff_image: webScreenshotArtifactSchema.optional(),
    }),
    z.object({
      ...webScreenshotDiffContextShape,
      status: z.literal("dimension_mismatch"),
      changed_bounds: z.null().optional(),
      region_diffs: z.null().optional(),
      compared_pixels: z.literal(0),
      changed_pixels: z.null(),
      changed_ratio: z.null(),
      maximum_channel_delta: z.null(),
      mean_absolute_channel_delta: z.null(),
    }),
  ])
  .superRefine((diff, context) => {
    const sameDimensions =
      diff.before.width === diff.after.width &&
      diff.before.height === diff.after.height;
    if (sameDimensions !== (diff.status !== "dimension_mismatch"))
      context.addIssue({
        code: "custom",
        path: ["status"],
        message: "Screenshot comparison status must match viewport dimensions",
      });
    if (
      diff.status !== "dimension_mismatch" &&
      diff.compared_pixels !== diff.before.width * diff.before.height
    )
      context.addIssue({
        code: "custom",
        path: ["compared_pixels"],
        message: "Compared pixel count must match the shared dimensions",
      });
    validateScreenshotSpatialMetrics(diff, context);
  });
export type WebScreenshotDiff = z.infer<typeof webScreenshotDiffSchema>;

/** Create a content-addressed PNG artifact from captured bytes. */
export const createWebScreenshotArtifact = (
  bytes: Buffer,
): WebScreenshotArtifact => {
  const sha256 = sha256Hex(bytes);
  return webScreenshotArtifactSchema.parse({
    sha256,
    bytes: bytes.byteLength,
    media_type: "image/png",
    data_base64: bytes.toString("base64"),
  });
};

/** Strict canonical base64 decoder used before digest validation. */
export const decodeCanonicalBase64 = (value: string): Buffer | undefined => {
  if (value.length === 0 || value.length % 4 !== 0) return undefined;
  const decoded = Buffer.from(value, "base64");
  return decoded.toString("base64") === value ? decoded : undefined;
};
