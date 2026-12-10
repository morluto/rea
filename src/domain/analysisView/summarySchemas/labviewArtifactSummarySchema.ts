import { producerSummarySchema } from "../analysisViewBase.js";
import { labviewArtifactSummarySchema } from "../labviewArtifactView.js";

export const labviewArtifactSummaryViewResultSchema = producerSummarySchema(
  "inspect_labview_artifact",
  labviewArtifactSummarySchema,
);
