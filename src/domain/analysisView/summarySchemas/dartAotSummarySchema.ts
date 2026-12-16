import { producerSummarySchema } from "../analysisViewBase.js";
import { dartAotSummarySchema } from "../dartAotView.js";

export const dartAotSummaryViewResultSchema = producerSummarySchema(
  "inspect_dart_aot",
  dartAotSummarySchema,
);
