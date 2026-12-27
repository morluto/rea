import { z } from "zod";
import {
  apkSignatureViewItemsSchema,
  apkSignatureViewRequestSchema,
} from "../../apkSignature/apkSignatureQuery.js";
import {
  producerSummarySchema,
  viewResultBaseFields,
} from "../analysisViewBase.js";
import {
  apkSignatureSourceCoverageSchema,
  apkSignatureSummarySchema,
} from "../apkSignatureView.js";

export const apkSignatureSummaryViewResultSchema = producerSummarySchema(
  "inspect_apk_signature",
  apkSignatureSummarySchema,
);

export const apkSignaturePageViewResultSchema = z.strictObject({
  ...viewResultBaseFields,
  kind: z.literal("apk-signature"),
  parent_operation: z.literal("inspect_apk_signature"),
  view: apkSignatureViewRequestSchema,
  items: apkSignatureViewItemsSchema,
  source_coverage: apkSignatureSourceCoverageSchema,
});
