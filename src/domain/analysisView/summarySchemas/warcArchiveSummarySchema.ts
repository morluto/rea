import { producerSummarySchema } from "../analysisViewBase.js";
import { warcArchiveSummarySchema } from "../warcArchiveView.js";

export const warcArchiveSummaryViewResultSchema = producerSummarySchema(
  "inspect_warc_archive",
  warcArchiveSummarySchema,
);
