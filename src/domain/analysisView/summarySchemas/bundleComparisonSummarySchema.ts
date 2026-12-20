import { z } from "zod";
import { bundleComparisonResultSchema } from "../../bundleComparison.js";
import { summaryViewResultBase } from "../analysisViewBase.js";

const comparison = bundleComparisonResultSchema.shape;

export const bundleComparisonSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  artifact: z.null(),
  parent_operation: z.literal("compare_bundles"),
  summary: z.strictObject({
    status: comparison.status,
    counts: comparison.summary,
    left_bundle_sha256: comparison.left_bundle_sha256,
    right_bundle_sha256: comparison.right_bundle_sha256,
    retained_changes: z.int().nonnegative(),
  }),
});
