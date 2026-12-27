import { producerSummarySchema } from "../analysisViewBase.js";
import { vsixPackageSummarySchema } from "../vsixPackageView.js";

export const vsixPackageSummaryViewResultSchema = producerSummarySchema(
  "inspect_vsix_package",
  vsixPackageSummarySchema,
);
