import { producerSummarySchema } from "../analysisViewBase.js";
import { machoSummarySchema } from "../machoView.js";

export const machoSummaryViewResultSchema = producerSummarySchema(
  "inspect_macho",
  machoSummarySchema,
);
