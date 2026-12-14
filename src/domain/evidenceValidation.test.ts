import { expect, it } from "vitest";

import {
  createEvidence,
  immutableEvidence,
  parseEvidence,
} from "./evidence.js";
import {
  readEvidence,
  readImmutableEvidence,
  safeParseEvidence,
  safeParseImmutableEvidence,
} from "./evidenceValidation.js";
import { SOURCE_CLOSURE_FIELD } from "./sourceClosure.js";
import { unknownTarget } from "./targetIdentity.js";

const record = createEvidence(
  unknownTarget("not-observed"),
  { id: "fixture.provider", name: "Fixture provider", version: null },
  {
    operation: "fixture_operation",
    parameters: {},
    result: { source: "Synthetic record" },
  },
);

/** A source-availability note this repository's one-shot CLI writes beside a record. */
const note = {
  publication: "not_published",
  complete: false,
  records: [],
  omitted_count: 1,
  omitted: [
    { evidence_id: `ev_${"a".repeat(64)}`, reason: "not_inlined" as const },
  ],
  recovery:
    "Rerun the same command with --evidence_output <new-bundle-path> to save the next result and its available linked records.",
};

const delivered = (extra: unknown) => ({ ...record, ...(extra as object) });

it("authenticates a delivered document as the record it carries", () => {
  const bare = parseEvidence(record);
  const parsed = safeParseEvidence(delivered({ [SOURCE_CLOSURE_FIELD]: note }));
  if (!parsed.ok) throw parsed.error;
  expect(parsed.value).toEqual(bare);
  expect(parsed.value.evidence_id).toBe(bare.evidence_id);
  // The note is a delivery fact, never a field of the authenticated record.
  expect(Object.hasOwn(parsed.value, SOURCE_CLOSURE_FIELD)).toBe(false);
});

it("authenticates the same document as a sealed caller-supplied source", () => {
  const value = delivered({ [SOURCE_CLOSURE_FIELD]: note });
  const mutable = readEvidence(value);
  if (!mutable.ok) throw mutable.error;
  const sealed = readImmutableEvidence(value);
  if (!sealed.ok) throw sealed.error;
  expect(sealed.value).toEqual(mutable.value);
  expect(sealed.value.evidence_id).toBe(record.evidence_id);
});

it("keeps canonical stored Evidence strict", () => {
  const value = delivered({ [SOURCE_CLOSURE_FIELD]: note });
  // A bundle record, a ledger record and a retained record are authenticated
  // by the strict parsers: the delivery note is not part of that contract.
  expect(() => parseEvidence(value)).toThrow(/source_closure/u);
  expect(() => immutableEvidence(value)).toThrow(/source_closure/u);
  expect(safeParseImmutableEvidence(value).ok).toBe(false);
});

it("still refuses every other extra key and a note of another shape", () => {
  expect(safeParseEvidence(delivered({ repaired: true })).ok).toBe(false);
  expect(safeParseEvidence(delivered({ [SOURCE_CLOSURE_FIELD]: [] })).ok).toBe(
    false,
  );
  expect(
    safeParseEvidence(
      delivered({ [SOURCE_CLOSURE_FIELD]: { ...note, complete: 1 } }),
    ).ok,
  ).toBe(false);
  expect(
    readImmutableEvidence(delivered({ [SOURCE_CLOSURE_FIELD]: "note" })).ok,
  ).toBe(false);
});
