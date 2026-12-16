import { producerSummarySchema } from "../analysisViewBase.js";
import { androidBugreportSummarySchema } from "../androidBugreportView.js";

export const androidBugreportSummaryViewResultSchema = producerSummarySchema(
  "inspect_android_bugreport",
  androidBugreportSummarySchema,
);
