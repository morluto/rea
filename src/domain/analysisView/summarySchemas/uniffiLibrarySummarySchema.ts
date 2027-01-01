import { producerSummarySchema } from "../analysisViewBase.js";
import { uniffiLibrarySummarySchema } from "../uniffiLibrarySummarySource.js";

export const uniffiLibrarySummaryViewResultSchema = producerSummarySchema(
  "inspect_uniffi_library",
  uniffiLibrarySummarySchema,
);
