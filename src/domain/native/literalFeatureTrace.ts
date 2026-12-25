import { z } from "zod";
import { literalFeatureMatchSchema } from "./literalFeatureMatch.js";
import { traceContainingProcedureSchema } from "./nativeObservation.js";

export const literalFeatureReferenceSchema = z.object({
  target_address: z.string(),
  source_address: z.string(),
  containing_procedure: traceContainingProcedureSchema,
  via: z
    .discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("cfstring"),
        record_address: z.string(),
      }),
      z.strictObject({
        kind: z.literal("string_interior"),
        byte_offset: z.int().positive(),
      }),
    ])
    .exactOptional()
    .describe(
      "Absent for references to target_address itself. cfstring: the source refers to the Objective-C string literal at record_address, whose CFString record points to target_address. string_interior: the source points byte_offset bytes into the matched string and uses the text from there on, which still contains the query.",
    ),
  source_classifications: z
    .array(
      z.strictObject({
        kind: z.literal("stored_pointer"),
        provenance: z.string(),
        width: z.int().positive(),
      }),
    )
    .exactOptional()
    .describe(
      "Provider-reported source classifications; omission means none were supplied. The list need not exhaust all kinds.",
    ),
});

export const literalFeatureTraceSchema = z.object({
  query: z.string(),
  search_mode: z.literal("literal"),
  matches: z.array(literalFeatureMatchSchema),
  references: z
    .array(literalFeatureReferenceSchema)
    .describe(
      "References to matched start addresses, uses of a Mach-O CFString literal and, where the provider supports byte ranges (Ghidra), references into a matched string whose remaining text contains the query. The last two carry via. References to interior bytes of procedures are not searched. Empty does not establish absence.",
    ),
  truncated: z
    .boolean()
    .describe(
      "True only when a provider reports a reference cap; false does not establish complete reference coverage.",
    ),
  residual_unknowns: z.array(z.string()),
});

export type LiteralFeatureReference = z.infer<
  typeof literalFeatureReferenceSchema
>;
