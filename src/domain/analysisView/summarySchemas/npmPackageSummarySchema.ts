import { producerSummarySchema } from "../analysisViewBase.js";
import { npmPackageSummarySchema } from "../npmPackageView.js";

export const npmPackageSummaryViewResultSchema = producerSummarySchema(
  "inspect_npm_package",
  npmPackageSummarySchema,
);
