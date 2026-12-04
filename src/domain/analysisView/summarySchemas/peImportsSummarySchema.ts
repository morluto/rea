import { producerSummarySchema } from "../analysisViewBase.js";
import { peImportsSummarySchema } from "../peImportsView.js";

export const peImportsSummaryViewResultSchema = producerSummarySchema(
  "inspect_pe_imports",
  peImportsSummarySchema,
);
