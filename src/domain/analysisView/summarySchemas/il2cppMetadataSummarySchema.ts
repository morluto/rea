import { producerSummarySchema } from "../analysisViewBase.js";
import { il2cppMetadataSummarySchema } from "../il2cppMetadataView.js";

/** Metadata identity and row counts for selected IL2CPP delivery. */
export const il2cppMetadataSummaryViewResultSchema = producerSummarySchema(
  "inspect_il2cpp_metadata",
  il2cppMetadataSummarySchema,
);
