import { producerSummarySchema } from "../analysisViewBase.js";
import { captureSummarySchema } from "../webNetworkCaptureView.js";

/** Exact historical capture summary, with no body or member-inventory payload. */
export const webNetworkCaptureSummaryViewResultSchema = producerSummarySchema(
  "inspect_web_network_capture",
  captureSummarySchema,
);
