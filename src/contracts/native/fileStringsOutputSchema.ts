import { fileStringsSummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/fileStringsSummarySchema.js";
import { fileStringsSchema } from "../../domain/native/fileStrings.js";
import { analysisDetailOutputSchemaOf } from "../analysisDetail.js";

/** Complete strings Evidence or its retained summary, shared by the named contract. */
export const fileStringsOutputSchema = analysisDetailOutputSchemaOf(
  fileStringsSchema,
  fileStringsSummaryViewResultSchema,
);
