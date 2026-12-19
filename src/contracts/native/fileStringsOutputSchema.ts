import { fileStringsSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/fileStringsSummarySchema.js";
import { fileStringsSchema } from "../../domain/native/fileStrings.js";
import { analysisDetailOutputSchemaOf } from "../analysisDetail.js";

export const fileStringsOutputSchema = analysisDetailOutputSchemaOf(
  fileStringsSchema,
  fileStringsSummaryViewResultSchema,
);
