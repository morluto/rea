import { z } from "zod";

/** Non-empty provider-reported pseudocode representation fact. */
export const pseudocodeRepresentationFactSchema = z.string().trim().min(1);

/**
 * Provider-reported representation facts for one pseudocode observation.
 * Absent fields stay unknown; consumers must never infer them from target
 * language, provider identity, or export file naming.
 */
export const pseudocodeRepresentationSchema = z
  .strictObject({
    language: pseudocodeRepresentationFactSchema
      .exactOptional()
      .describe(
        "Provider-reported pseudocode language when explicitly established, for example rust-language or c-language.",
      ),
    representation: pseudocodeRepresentationFactSchema
      .exactOptional()
      .describe(
        "Provider-reported pseudocode representation form when explicitly established.",
      ),
  })
  .refine(
    (value) =>
      value.language !== undefined || value.representation !== undefined,
    "Pseudocode representation must establish at least one fact.",
  );

export type PseudocodeRepresentation = z.infer<
  typeof pseudocodeRepresentationSchema
>;
