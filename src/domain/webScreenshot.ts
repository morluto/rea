import { z } from "zod";
import {
  webScreenshotRegionSchema,
  webScreenshotRegionsSchema,
  screenshotRegionPixelVisitBudgetSchema,
  screenshotWorkingMemoryBudgetSchema,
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
  BROWSER_PAGE_URL_ABSOLUTE_RULE,
  BROWSER_PAGE_URL_CREDENTIALS_RULE,
  browserAllowedFilePathsSchema,
  browserAllowedOriginsSchema,
  browserObservationEndpointSchema,
  browserPageUrlSchema,
  browserTargetIdSchema,
} from "./browserObservation.js";
import { browserVersionSchema } from "./browserObservationSchemas.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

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

const OWNED_MODE_WITHOUT_CDP_ENDPOINT_RULE =
  "Owned mode uses url without cdp_endpoint";
const OWNED_MODE_WITHOUT_TARGET_ID_RULE =
  "Owned mode uses url without target_id";
const OWNED_MODE_ALLOWED_FILE_PATHS_RULE =
  "Owned mode captures HTTP(S) URLs and accepts no allowed_file_paths";
const OWNED_MODE_DISCOVERY_TIMEOUT_RULE =
  "Owned mode launches its own browser and accepts no discovery_timeout_ms";
const PASSIVE_MODE_VIEWPORT_RULE =
  "Passive mode inherits the page viewport; pass url to use owned mode";
const MODE_SELECTION_RULE =
  "Passive mode requires cdp_endpoint and target_id, or pass url for owned mode";
const CAPTURE_WEB_SCREENSHOT_INPUT_RULES = [
  BROWSER_PAGE_URL_ABSOLUTE_RULE,
  BROWSER_PAGE_URL_CREDENTIALS_RULE,
  OWNED_MODE_WITHOUT_CDP_ENDPOINT_RULE,
  OWNED_MODE_WITHOUT_TARGET_ID_RULE,
  OWNED_MODE_ALLOWED_FILE_PATHS_RULE,
  OWNED_MODE_DISCOVERY_TIMEOUT_RULE,
  PASSIVE_MODE_VIEWPORT_RULE,
  MODE_SELECTION_RULE,
]
  .map((rule) => `${rule}.`)
  .join(" ");

export const captureWebScreenshotInputSchema = z
  .strictObject({
    cdp_endpoint: browserObservationEndpointSchema.optional(),
    allowed_origins: browserAllowedOriginsSchema,
    allowed_file_paths: browserAllowedFilePathsSchema,
    discovery_timeout_ms: browserDiscoveryTimeoutSchema,
    target_id: browserTargetIdSchema.optional(),
    command_timeout_ms: webRuntimeCommandTimeoutSchema,
    url: browserPageUrlSchema
      .optional()
      .describe(
        "Owned mode: absolute HTTP(S) page URL REA loads in a disposable headless browser before capturing its visible viewport. Omit cdp_endpoint and target_id.",
      ),
    viewport: z
      .strictObject({
        width: z
          .int()
          .positive()
          .describe("Emulated viewport width in CSS pixels"),
        height: z
          .int()
          .positive()
          .describe("Emulated viewport height in CSS pixels"),
      })
      .optional()
      .describe(
        "Owned mode: viewport in CSS pixels; defaults to 1280x720. Passive mode inherits the page viewport.",
      ),
  })
  .superRefine((input, context) => {
    const owned = input.url !== undefined;
    if (owned) {
      if (input.cdp_endpoint !== undefined)
        context.addIssue({
          code: "custom",
          path: ["cdp_endpoint"],
          message: OWNED_MODE_WITHOUT_CDP_ENDPOINT_RULE,
        });
      if (input.target_id !== undefined)
        context.addIssue({
          code: "custom",
          path: ["target_id"],
          message: OWNED_MODE_WITHOUT_TARGET_ID_RULE,
        });
      if (input.allowed_file_paths.length > 0)
        context.addIssue({
          code: "custom",
          path: ["allowed_file_paths"],
          message: OWNED_MODE_ALLOWED_FILE_PATHS_RULE,
        });
      if (input.discovery_timeout_ms !== undefined)
        context.addIssue({
          code: "custom",
          path: ["discovery_timeout_ms"],
          message: OWNED_MODE_DISCOVERY_TIMEOUT_RULE,
        });
      return;
    }
    if (input.viewport !== undefined)
      context.addIssue({
        code: "custom",
        path: ["viewport"],
        message: PASSIVE_MODE_VIEWPORT_RULE,
      });
    if (input.cdp_endpoint === undefined)
      context.addIssue({
        code: "custom",
        path: ["cdp_endpoint"],
        message: MODE_SELECTION_RULE,
      });
    if (input.target_id === undefined)
      context.addIssue({
        code: "custom",
        path: ["target_id"],
        message: MODE_SELECTION_RULE,
      });
  })
  .describe(CAPTURE_WEB_SCREENSHOT_INPUT_RULES);
export type CaptureWebScreenshotInput = z.infer<
  typeof captureWebScreenshotInputSchema
>;
export type OwnedCaptureWebScreenshotInput = CaptureWebScreenshotInput & {
  readonly url: string;
};
export type PassiveCaptureWebScreenshotInput = CaptureWebScreenshotInput & {
  readonly cdp_endpoint: NonNullable<CaptureWebScreenshotInput["cdp_endpoint"]>;
  readonly target_id: string;
};
export const isOwnedWebScreenshotInput = (
  input: CaptureWebScreenshotInput,
): input is OwnedCaptureWebScreenshotInput => input.url !== undefined;
export const isPassiveWebScreenshotInput = (
  input: CaptureWebScreenshotInput,
): input is PassiveCaptureWebScreenshotInput =>
  input.cdp_endpoint !== undefined && input.target_id !== undefined;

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
  lifecycle: z
    .strictObject({
      mode: z.literal("owned"),
      process_ownership: z.literal("provider-owned"),
      cleanup: z.enum(["terminated-owned-process", "incomplete"]),
    })
    .optional(),
  completeness: browserCompletenessSchema,
  limitations: z.array(z.string()),
});
export type WebScreenshot = z.infer<typeof webScreenshotSchema>;

export const DEFAULT_REGION_CELL_PIXELS = 16;
export const DEFAULT_MAX_REGIONS = 32;

export const compareWebScreenshotsInputSchema = z.strictObject({
  before: webScreenshotArtifactSchema,
  after: webScreenshotArtifactSchema,
  channel_threshold: z.int().min(0).max(255).default(0),
  region_cell_pixels: z
    .int()
    .min(4)
    .max(256)
    .default(DEFAULT_REGION_CELL_PIXELS),
  max_regions: z.int().min(1).max(1024).default(DEFAULT_MAX_REGIONS),
  include_diff_image: z.boolean().default(false),
  max_region_pixel_visits: screenshotRegionPixelVisitBudgetSchema.describe(
    "Maximum additional pixel comparisons across selected regions. Overlaps count independently. Defaults to 67108864; raise this per-call budget or select fewer/smaller regions after a work refusal.",
  ),
  max_working_memory_bytes: screenshotWorkingMemoryBudgetSchema.describe(
    "Maximum estimated memory for the decoded images. Defaults to 268435456; raise it for long or high-density screenshots after a memory refusal.",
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

export const webScreenshotChangedRegionSchema = z.object({
  x: z.int().min(0),
  y: z.int().min(0),
  width: z.int().min(1),
  height: z.int().min(1),
  changed_pixels: z.int().min(1),
});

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

export const decodeCanonicalBase64 = (value: string): Buffer | undefined => {
  if (value.length === 0 || value.length % 4 !== 0) return undefined;
  const decoded = Buffer.from(value, "base64");
  return decoded.toString("base64") === value ? decoded : undefined;
};
