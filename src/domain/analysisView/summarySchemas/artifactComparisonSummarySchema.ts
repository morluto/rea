import { z } from "zod";
import { artifactComparisonResultSchema } from "../../artifactComparison.js";
import { summaryViewResultBase } from "../analysisViewBase.js";

const comparison = artifactComparisonResultSchema.shape;

export const artifactComparisonSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  artifact: z.null(),
  parent_operation: z.literal("compare_artifacts"),
  summary: z.strictObject({
    status: comparison.status,
    counts: comparison.summary,
    left_manifest_id: comparison.left_manifest_id,
    right_manifest_id: comparison.right_manifest_id,
    retained_changes: z.int().nonnegative(),
  }),
});
