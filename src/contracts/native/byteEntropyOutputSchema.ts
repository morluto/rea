import { byteEntropySummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/byteEntropySummarySchema.js";
import { byteEntropySchema } from "../../domain/native/byteEntropy.js";
import { analysisDetailOutputSchemaOf } from "../analysisDetail.js";

export const byteEntropyOutputSchema = analysisDetailOutputSchemaOf(
  byteEntropySchema,
  byteEntropySummaryViewResultSchema,
);
