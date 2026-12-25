import { producerSummarySchema } from "../analysisViewBase.js";
import { bamlDocumentSummarySchema } from "../bamlDocumentView.js";

export const bamlDocumentSummaryViewResultSchema = producerSummarySchema(
  "inspect_baml",
  bamlDocumentSummarySchema,
);
