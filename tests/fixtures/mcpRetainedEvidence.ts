import { z } from "zod";

export function retainedEvidenceReference(error: {
  readonly details?: Readonly<Record<string, unknown>> | undefined;
}): { readonly evidence_id: string } {
  return z
    .object({
      partial_observation: z.object({
        kind: z.literal("retained-evidence"),
        evidence_id: z.string(),
      }),
    })
    .parse(error.details).partial_observation;
}
