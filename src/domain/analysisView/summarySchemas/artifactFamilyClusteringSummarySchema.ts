import { z } from "zod";
import { artifactFamilyClusteringResultSchema } from "../../artifactFamilyClustering.js";
import { summaryViewResultBase } from "../analysisViewBase.js";

export const artifactFamilyClusteringSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  artifact: z.null(),
  parent_operation: z.literal("cluster_artifacts"),
  summary: z.strictObject({
    status: artifactFamilyClusteringResultSchema.shape.status,
    counts: artifactFamilyClusteringResultSchema.shape.summary,
    source_coverage: artifactFamilyClusteringResultSchema.shape.coverage,
  }),
});
