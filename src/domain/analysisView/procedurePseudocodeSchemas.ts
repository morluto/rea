import { z } from "zod";

export const decompileAnalysisSchema = z.enum([
  "independent_fresh",
  "call_destination",
]);

export const procedurePseudocodeSelectionSchema = z.strictObject({
  procedure: z.string(),
  document: z.string().optional(),
  analysis: decompileAnalysisSchema.optional(),
});

export const procedurePseudocodeSummarySchema = z.strictObject({
  selection: procedurePseudocodeSelectionSchema,
  pseudocode: z.discriminatedUnion("available", [
    z.strictObject({
      available: z.literal(true),
      code_units: z.number().int().nonnegative(),
      unit: z.literal("utf16-code-units"),
    }),
    z.strictObject({
      available: z.literal(false),
      reason: z.literal("Provider returned null"),
    }),
  ]),
});
