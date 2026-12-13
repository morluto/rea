import { z } from "zod";

import { integrityContradictionSchema } from "../../artifactGraph.js";
import {
  producerSummarySchema,
  viewResultBaseFields,
} from "../analysisViewBase.js";
import {
  artifactExtractionSummarySchema,
  artifactExtractionViewRequestSchema,
  extractedArtifactRowSchema,
} from "../artifactExtractionView.js";

/** Identity, verification and counts of one retained extraction. */
export const artifactExtractionSummaryViewResultSchema = producerSummarySchema(
  "extract_artifact",
  artifactExtractionSummarySchema,
);
const { parent_operation } = artifactExtractionSummaryViewResultSchema.shape;

/** One page of written files, integrity contradictions or residual paths. */
export const artifactExtractionPageViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("artifact-extraction"),
  parent_operation,
  view: artifactExtractionViewRequestSchema,
  output_root: z.string().min(1),
  items: z.array(
    z.union([
      extractedArtifactRowSchema,
      integrityContradictionSchema,
      z.string(),
    ]),
  ),
  byte_limited: z.boolean(),
});
