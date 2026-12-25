import { producerSummarySchema } from "../analysisViewBase.js";
import { nativeExportsSummarySchema } from "../nativeExportsView.js";

export const nativeExportsSummaryViewResultSchema = producerSummarySchema(
  "inspect_native_exports",
  nativeExportsSummarySchema,
);
