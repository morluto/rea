import { z } from "zod";

import { prefixedDigestSchema } from "./digests.js";
import { evidenceSchema } from "./evidence.js";
import { isRecord } from "../kernel/isRecord.js";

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
 * identity and `--filter-output` paths are unchanged. Stored Evidence stays
 * strict, so a reader separates this field before authenticating the record.
 */
export const sourceClosureSchema = z.union([
  z.strictObject({
    publication: z.literal("not_published"),
    complete: z.boolean(),
    /** Set when the cited records could not all be examined. */
    collection_failure: z.string().min(1).optional(),
    records: z.array(evidenceSchema).readonly(),
    omitted_count: z.int().min(0),
    omitted: z.array(sourceClosureOmissionSchema).readonly(),
    recovery: z.string().min(1),
  }),
  // The records could not be examined at all, so their availability is
  // unknown rather than absent.
  z.strictObject({
    publication: z.literal("not_published"),
    complete: z.literal(false),
    collection_failure: z.string().min(1),
    recovery: z.string().min(1),
  }),
]);

/** The field a CLI one-shot delivery carries its source note in. */
export const SOURCE_CLOSURE_FIELD = "source_closure";

/** One-shot delivery may annotate the canonical record with source availability. */
export const evidenceDeliverySchema = evidenceSchema.safeExtend({
  [SOURCE_CLOSURE_FIELD]: sourceClosureSchema.exactOptional(),
});

/**
 * Separate the delivery note from a caller-supplied document, so a saved
 * `--json` result is still Evidence. Only this repository's own delivery shape
 * is separated: any other extra key stays, and the record keeps its strict
 * Evidence contract. A note that does not parse is not the delivery shape and
 * is left where it is, so the record's own validation names it.
 */
export const withoutDeliveryNote = (value: unknown): unknown => {
  if (!isRecord(value) || !Object.hasOwn(value, SOURCE_CLOSURE_FIELD))
    return value;
  if (!sourceClosureSchema.safeParse(value[SOURCE_CLOSURE_FIELD]).success)
    return value;
  const { [SOURCE_CLOSURE_FIELD]: _note, ...record } = value;
  return record;
};
