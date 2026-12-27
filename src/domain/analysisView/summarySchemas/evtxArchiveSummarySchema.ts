import { producerSummarySchema } from "../analysisViewBase.js";
import { evtxArchiveSummarySchema } from "../evtxArchiveView.js";

export const evtxArchiveSummaryViewResultSchema = producerSummarySchema(
  "inspect_evtx_archive",
  evtxArchiveSummarySchema,
);
