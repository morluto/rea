import { z } from "zod";

/** Selected procedure for function dossier and native API analysis. */
export const nativeProcedureInputSchema = z.strictObject({
  procedure: z.string().min(1).describe("A procedure name or address"),
});

/** Additional static structure can require independent provider passes. */
export const functionAnalysisInputSchema = nativeProcedureInputSchema.extend({
  include_structure: z
    .boolean()
    .exactOptional()
    .describe(
      "Request Kuna's bounded control flow and typed references. Adds native analysis passes. Other providers retain their usual dossier.",
    ),
});
