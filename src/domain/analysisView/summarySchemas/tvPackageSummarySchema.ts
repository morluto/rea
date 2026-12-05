import { z } from "zod";
import { summaryViewResultBase } from "../analysisViewBase.js";
import {
  tizenPackageSummarySchema,
  webosPackageSummarySchema,
} from "../tvPackageView.js";

export const tizenPackageSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  parent_operation: z.literal("inspect_tizen_package"),
  summary: tizenPackageSummarySchema,
});

export const webosPackageSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  parent_operation: z.literal("inspect_webos_package"),
  summary: webosPackageSummarySchema,
});
