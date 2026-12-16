import { z } from "zod";
import { artifactSchema, summaryViewResultBase } from "../analysisViewBase.js";
import { nativeByteReadSummarySchema } from "../nativeByteReadView.js";
import { nativeViewSourceContext } from "../nativeViewContext.js";

/** Compact read_bytes metadata and hex prefix without the complete hex payload. */
export const nativeByteReadSummaryViewResultSchema = z.strictObject({
  ...summaryViewResultBase,
  ...nativeViewSourceContext,
  artifact: artifactSchema.nullable(),
  parent_operation: z.literal("read_bytes"),
  summary: nativeByteReadSummarySchema,
});
