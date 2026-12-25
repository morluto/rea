import { producerSummarySchema } from "../analysisViewBase.js";
import { netTraceSummarySchema } from "../netTraceView.js";

export const netTraceSummaryViewResultSchema = producerSummarySchema(
  "inspect_nettrace",
  netTraceSummarySchema,
);
