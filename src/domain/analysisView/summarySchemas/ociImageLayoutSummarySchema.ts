import { producerSummarySchema } from "../analysisViewBase.js";
import { ociImageLayoutSummarySchema } from "../ociImageLayoutView.js";

export const ociImageLayoutSummaryViewResultSchema = producerSummarySchema(
  "inspect_oci_image_layout",
  ociImageLayoutSummarySchema,
);
