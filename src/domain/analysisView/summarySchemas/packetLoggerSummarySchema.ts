import { producerSummarySchema } from "../analysisViewBase.js";
import { packetLoggerSummarySchema } from "../packetLoggerView.js";

export const packetLoggerSummaryViewResultSchema = producerSummarySchema(
  "inspect_packetlogger",
  packetLoggerSummarySchema,
);
