import { producerSummarySchema } from "../analysisViewBase.js";
import { firmwareVectorTableSummarySchema } from "../firmwareVectorTableView.js";

export const firmwareVectorTableSummaryViewResultSchema = producerSummarySchema(
  "inspect_firmware_vector_table",
  firmwareVectorTableSummarySchema,
);
