import { z } from "zod";
import { summaryViewResultBase } from "../analysisViewBase.js";
import { squirrelPackageSummarySchema } from "../squirrelPackageView.js";

export const squirrelPackageSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  parent_operation: z.literal("inspect_squirrel_package"),
  summary: squirrelPackageSummarySchema,
});
