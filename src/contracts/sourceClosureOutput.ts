import { z } from "zod";

import { prefixedDigestSchema } from "../domain/digests.js";
import { evidenceSchema } from "../domain/evidence.js";

/** One cited record a delivery did not carry, and why it is absent. */
const sourceClosureOmissionSchema = z.strictObject({
  evidence_id: prefixedDigestSchema("ev"),
  reason: z
    .enum(["not_captured", "not_inlined"])
    .describe(
      "not_captured: this invocation never held the record. not_inlined: it held the record without delivering it.",
    ),
});

/**
 * What one CLI one-shot delivery holds of the sources its record cites. A
 * complete result that fits the agent result budget and wrote no bundle
 * carries this beside the record, the same shape a failed publication reports
 * under `details.source_closure`.
 *
 * It is a delivery fact, not part of the record: the record's own bytes,
 * identity and `--filter-output` paths are unchanged, and this field never
 * appears on an MCP reply, whose session retains the sources instead.
 */
export const sourceClosureOutputSchema = z.union([
  z.strictObject({
    publication: z.literal("not_published"),
    complete: z.boolean(),
    records: z.array(evidenceSchema).readonly(),
    omitted_count: z.int().min(0),
    omitted: z.array(sourceClosureOmissionSchema).readonly(),
    recovery: z.string().min(1),
  }),
  // The cited records could not be examined, so their availability is
  // unknown rather than absent.
  z.strictObject({
    publication: z.literal("not_published"),
    complete: z.literal(false),
    collection_failure: z.string().min(1),
    recovery: z.string().min(1),
  }),
]);
