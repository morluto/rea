import { producerSummarySchema } from "../analysisViewBase.js";
import { peResourcesSummarySchema } from "../peResourcesView.js";

export const peResourcesSummaryViewResultSchema = producerSummarySchema(
  "inspect_pe_resources",
  peResourcesSummarySchema,
);
