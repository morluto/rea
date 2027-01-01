import { producerSummarySchema } from "../analysisViewBase.js";
import { captureSummarySchema } from "../webNetworkCaptureView.js";

export const webNetworkCaptureSummaryViewResultSchema = producerSummarySchema(
  "inspect_web_network_capture",
  captureSummarySchema,
);
