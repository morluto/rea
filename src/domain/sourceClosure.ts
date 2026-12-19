import { z } from "zod";

import { prefixedDigestSchema } from "./digests.js";
import { evidenceSchema } from "./evidence.js";
import { isRecord } from "../kernel/isRecord.js";

const sourceClosureOmissionSchema = z.strictObject({
  evidence_id: prefixedDigestSchema("ev"),
  reason: z
    .enum(["not_captured", "not_inlined"])
    .describe(
      "not_captured: this invocation never held the record. not_inlined: it held the record without delivering it.",
    ),
});

export const sourceClosureSchema = z.union([
  z.strictObject({
    publication: z.literal("not_published"),
    complete: z.boolean(),
    collection_failure: z.string().min(1).optional(),
    records: z.array(evidenceSchema).readonly(),
    omitted_count: z.int().min(0),
    omitted: z.array(sourceClosureOmissionSchema).readonly(),
    recovery: z.string().min(1),
  }),
  z.strictObject({
    publication: z.literal("not_published"),
    complete: z.literal(false),
    collection_failure: z.string().min(1),
    recovery: z.string().min(1),
  }),
]);

export const SOURCE_CLOSURE_FIELD = "source_closure";

export const evidenceDeliverySchema = evidenceSchema.safeExtend({
  [SOURCE_CLOSURE_FIELD]: sourceClosureSchema.exactOptional(),
});

export const withoutDeliveryNote = (value: unknown): unknown => {
  if (!isRecord(value) || !Object.hasOwn(value, SOURCE_CLOSURE_FIELD))
    return value;
  if (!sourceClosureSchema.safeParse(value[SOURCE_CLOSURE_FIELD]).success)
    return value;
  const { [SOURCE_CLOSURE_FIELD]: _note, ...record } = value;
  return record;
};
