import { producerSummarySchema } from "../analysisViewBase.js";
import { rokuPackageSummarySchema } from "../rokuPackageView.js";

export const rokuPackageSummaryViewResultSchema = producerSummarySchema(
  "inspect_roku_package",
  rokuPackageSummarySchema,
);
