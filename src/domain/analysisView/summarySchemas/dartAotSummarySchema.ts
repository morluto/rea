import { producerSummarySchema } from "../analysisViewBase.js";
import { dartAotSummarySchema } from "../dartAotView.js";

/** Exact snapshot and pool-coverage carrier for selected AOT delivery. */
export const dartAotSummaryViewResultSchema = producerSummarySchema(
  "inspect_dart_aot",
  dartAotSummarySchema,
);
