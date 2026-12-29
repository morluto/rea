import { z } from "zod";

import {
  layoutChangePageSize,
  layoutDiffSchema,
} from "./webElementLayoutDiff.js";
import { emptyArraySchema } from "./emptyArraySchema.js";
import { comparisonStatusForRows } from "./comparisonStatus.js";
import { presentCompleteObservation } from "./schemaAnnotations.js";
import { webPageInspectionSchema } from "./browserObservationSchemas.js";
import {
  defaultResponseMatchWork,
  maximumResponseMatchWork,
} from "./webCaptureResponseMatching.js";
import { webMcpDiscoverySchema } from "./webMcpDiscovery.js";

export const captureSnapshotSchema = z.object({
  inspection: presentCompleteObservation(
    webPageInspectionSchema.describe(
      "Complete normalized_result from inspect_web_page, including capture identity, observations, completeness, and limitations.",
    ),
  ),
  webmcp: presentCompleteObservation(webMcpDiscoverySchema)
    .nullable()
    .default(null)
    .describe(
      "Complete normalized_result from discover_webmcp_tools for this capture, or null when it was not recorded.",
    ),
});

export const compareWebCapturesInputSchema = z.strictObject({
  before: captureSnapshotSchema,
  after: captureSnapshotSchema,
  layout_change_offset: z
    .int()
    .nonnegative()
    .optional()
    .describe(
      `Zero-based offset for up to ${layoutChangePageSize} main-document layout changes. Continue with dimensions.layout.coverage.next_offset on the same captures.`,
    ),
  max_response_match_work: z
    .int()
    .min(1)
    .max(maximumResponseMatchWork)
    .optional()
    .describe(
      `Maximum work units for matching partially known HTTP responses in this comparison (default ${defaultResponseMatchWork}). Counts candidate field comparisons and graph visits.`,
    ),
});

const changeSchema = z.object({
  identity: z.string(),
  change: z.enum(["added", "removed", "modified"]),
});
const emptyDimensionShape = {
  total_changes: z.literal(0),
  changes: emptyArraySchema,
};
const dimensionSchema = z.union([
  z
    .object({
      status: z.literal("changed"),
      total_changes: z.int().min(1),
      changes: z.array(changeSchema),
      reason: z
        .string()
        .nullable()
        .describe(
          "Why comparison coverage was incomplete, or null when it was complete. When non-null, total_changes is a lower bound and further changes may be hidden.",
        ),
    })
    .superRefine((dimension, context) => {
      if (dimension.changes.length !== dimension.total_changes)
        context.addIssue({
          code: "custom",
          message: "Inline changes must equal total changes",
          path: ["total_changes"],
        });
    }),
  z.object({
    ...emptyDimensionShape,
    status: z.literal("unchanged"),
    reason: z.null(),
  }),
  z.object({
    ...emptyDimensionShape,
    status: z.literal("unknown"),
    reason: z.string(),
  }),
]);
export const webCaptureDiffSchema = z
  .object({
    overall_status: z.enum(["changed", "unchanged", "unknown"]),
    before_target: z.object({ target_id: z.string(), url: z.string() }),
    after_target: z.object({ target_id: z.string(), url: z.string() }),
    response_matching: z
      .object({
        work_limit: z.int().positive(),
        source: z.enum(["default", "parameter"]),
        work_used: z.int().nonnegative(),
        limited: z.boolean(),
        recovery: z
          .union([
            z.object({
              action: z.literal("increase_parameter"),
              parameter: z.literal("max_response_match_work"),
              maximum: z.int().positive(),
            }),
            z.object({ action: z.literal("compare_narrower_captures") }),
          ])
          .nullable(),
      })
      .superRefine((value, ctx) => {
        if (value.work_used > value.work_limit)
          ctx.addIssue({
            code: "custom",
            path: ["work_used"],
            message: "Charged work exceeds the comparison limit",
          });
        if (value.limited !== (value.recovery !== null))
          ctx.addIssue({
            code: "custom",
            path: ["recovery"],
            message: "Only unfinished matching requires recovery",
          });
        if (
          value.recovery?.action === "increase_parameter" &&
          value.recovery.maximum <= value.work_limit
        )
          ctx.addIssue({
            code: "custom",
            path: ["recovery", "maximum"],
            message: "A retry must permit more work",
          });
      })
      .optional()
      .describe(
        "HTTP matching work and recovery. Older saved comparisons may omit this field.",
      ),
    dimensions: z.object({
      dom_structure: dimensionSchema,
      layout: layoutDiffSchema.optional(),
      scripts: dimensionSchema,
      resources: dimensionSchema,
      network: dimensionSchema,
      metadata: dimensionSchema,
      webmcp: dimensionSchema,
      accessibility: dimensionSchema,
      storage: dimensionSchema,
    }),
    limitations: z.array(z.string()),
  })
  .superRefine((comparison, context) => {
    const expected = comparisonStatusForRows(
      Object.values(comparison.dimensions).filter((d) => d !== undefined),
    );
    if (comparison.overall_status !== expected)
      context.addIssue({
        code: "custom",
        message: "Overall status must summarize dimension statuses",
        path: ["overall_status"],
      });
  });

export type CompareWebCapturesInput = z.infer<
  typeof compareWebCapturesInputSchema
>;
export type WebCaptureDiff = z.infer<typeof webCaptureDiffSchema>;
export type WebCaptureDimension = z.infer<typeof dimensionSchema>;
export type WebCaptureChange = WebCaptureDimension["changes"][number];
