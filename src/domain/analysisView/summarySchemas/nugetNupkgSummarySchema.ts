import { producerSummarySchema } from "../analysisViewBase.js";
import { nugetNupkgSummarySchema } from "../nugetNupkgView.js";

export const nugetNupkgSummaryViewResultSchema = producerSummarySchema(
  "inspect_nuget_nupkg",
  nugetNupkgSummarySchema,
);
