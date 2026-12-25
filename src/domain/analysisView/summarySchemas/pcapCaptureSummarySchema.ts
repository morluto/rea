import { producerSummarySchema } from "../analysisViewBase.js";
import { pcapSummarySchema } from "../pcapCaptureView.js";

export const pcapCaptureSummaryViewResultSchema = producerSummarySchema(
  "inspect_pcap_capture",
  pcapSummarySchema,
);
