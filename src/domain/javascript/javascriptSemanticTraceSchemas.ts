import { z } from "zod";

import { evidenceSchema } from "../evidence.js";
import {
  javaScriptSemanticQueryInputSchema,
  javaScriptSemanticQueryResultSchema,
} from "./javascriptSemanticQuerySchemas.js";
import { prefixedDigestSchema } from "../digests.js";

const evidenceIdSchema = prefixedDigestSchema("ev");

export const traceJavaScriptSemanticsInputSchema = z.strictObject({
  application: evidenceSchema,
  query: javaScriptSemanticQueryInputSchema,
});

export const javaScriptSemanticTraceResultSchema =
  javaScriptSemanticQueryResultSchema.extend({
    source_evidence_id: evidenceIdSchema,
    evidence_links: z.array(evidenceIdSchema).length(1),
  });

export type JavaScriptSemanticTraceResult = z.infer<
  typeof javaScriptSemanticTraceResultSchema
>;
