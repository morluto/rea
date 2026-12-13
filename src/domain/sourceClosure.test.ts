import { expect, it } from "vitest";

import {
  SOURCE_CLOSURE_FIELD,
  sourceClosureSchema,
  withoutDeliveryNote,
} from "./sourceClosure.js";

const note = {
  publication: "not_published",
  complete: false,
  records: [],
  omitted_count: 1,
  omitted: [{ evidence_id: `ev_${"a".repeat(64)}`, reason: "not_inlined" }],
  recovery: "Rerun with --evidence_output <new-bundle-path>.",
};

it("accepts a note that also reports an examination failure", () => {
  // `collectSourceClosure` reports the records it did reach and the failure
  // that stopped it from examining the rest in the same result.
  const parsed = sourceClosureSchema.safeParse({
    ...note,
    collection_failure: "EvidenceIntegrityError",
  });
  expect(parsed.success).toBe(true);
});

it("accepts a note whose closure is unknown", () => {
  expect(
    sourceClosureSchema.safeParse({
      publication: "not_published",
      complete: false,
      collection_failure: "ZodError",
      recovery: note.recovery,
    }).success,
  ).toBe(true);
});

it("separates the delivery note from a saved result", () => {
  const record = { evidence_id: `ev_${"b".repeat(64)}`, operation: "trace" };
  expect(
    withoutDeliveryNote({ ...record, [SOURCE_CLOSURE_FIELD]: note }),
  ).toEqual(record);
});

it("leaves a record with no note untouched", () => {
  const record = { evidence_id: `ev_${"c".repeat(64)}`, operation: "trace" };
  expect(withoutDeliveryNote(record)).toBe(record);
});

it("leaves an unknown extra field for the record's own validation", () => {
  const value = { evidence_id: `ev_${"d".repeat(64)}`, repaired: true };
  expect(withoutDeliveryNote(value)).toBe(value);
});

it("leaves a note that is not this shape for the record's own validation", () => {
  const value = { evidence_id: `ev_${"e".repeat(64)}`, source_closure: [] };
  expect(withoutDeliveryNote(value)).toBe(value);
});
