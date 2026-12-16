import { z } from "zod";
import { modelArtifactViewRequestSchema } from "../../model/modelArtifactQuery.js";
import {
  producerSummarySchema,
  viewResultBaseFields,
} from "../analysisViewBase.js";
import {
  modelArtifactSummarySchema,
  modelArtifactViewContextSchema,
  modelArtifactViewItemsSchema,
} from "../modelArtifactView.js";

export const modelArtifactSummaryViewResultSchema = producerSummarySchema(
  "inspect_model_artifact",
  modelArtifactSummarySchema,
);

export const modelArtifactPageViewResultSchema = z.strictObject({
  kind: z.literal("model-artifact"),
  view: modelArtifactViewRequestSchema,
  items: modelArtifactViewItemsSchema,
  ...viewResultBaseFields,
  ...modelArtifactViewContextSchema.shape,
  parent_operation: z.literal("inspect_model_artifact"),
});
