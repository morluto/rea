import { producerSummarySchema } from "../analysisViewBase.js";
import { machoSummarySchema } from "../machoView.js";

/** Exact slice identity and collection counts for Mach-O's selected delivery. */
export const machoSummaryViewResultSchema = producerSummarySchema(
  "inspect_macho",
  machoSummarySchema,
);
