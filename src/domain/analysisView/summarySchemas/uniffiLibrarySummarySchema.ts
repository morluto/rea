import { producerSummarySchema } from "../analysisViewBase.js";
import { uniffiLibrarySummarySchema } from "../uniffiLibraryView.js";

export const uniffiLibrarySummaryViewResultSchema = producerSummarySchema(
  "inspect_uniffi_library",
  uniffiLibrarySummarySchema,
);
