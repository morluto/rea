import { producerSummarySchema } from "../analysisViewBase.js";
import { debPackageSummarySchema } from "../debPackageView.js";

export const debPackageSummaryViewResultSchema = producerSummarySchema(
  "inspect_deb_package",
  debPackageSummarySchema,
);
