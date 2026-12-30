import { producerSummarySchema } from "../analysisViewBase.js";
import {
  tizenPackageSummarySchema,
  webosPackageSummarySchema,
} from "../tvPackageView.js";

export const tizenPackageSummaryViewResultSchema = producerSummarySchema(
  "inspect_tizen_package",
  tizenPackageSummarySchema,
);

export const webosPackageSummaryViewResultSchema = producerSummarySchema(
  "inspect_webos_package",
  webosPackageSummarySchema,
);
