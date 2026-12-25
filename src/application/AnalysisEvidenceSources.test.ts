import { expect, it } from "vitest";

import {
  analysisSourceClosure,
  type UndeliveredSourceClosure,
  type SourceClosure,
} from "./AnalysisEvidenceSources.js";
import {
  createEvidence,
  type Evidence,
  type EvidenceProvider,
} from "../domain/evidence.js";
import { unknownTarget } from "../domain/targetIdentity.js";

const deliveredSourceClosure = (
  evidence: Evidence,
  captured: readonly Evidence[],
) => analysisSourceClosure({ kind: "delivered", evidence }, captured);

const named = (
  closure: SourceClosure | undefined,
): UndeliveredSourceClosure => {
  if (closure === undefined || !("records" in closure))
    throw new Error(`Expected a named closure: ${JSON.stringify(closure)}`);
  return closure;
};

const provider: EvidenceProvider = {
  id: "fixture",
  name: "Fixture provider",
  version: "1",
};

const source = (label: string): Evidence =>
  createEvidence(unknownTarget("not-observed"), provider, {
    operation: "fixture_source",
    parameters: {},
    result: { label },
  });

const observation = (links: readonly string[]): Evidence =>
  createEvidence(unknownTarget("not-observed"), provider, {
    operation: "fixture_observation",
    parameters: {},
    result: { done: true },
    evidenceLinks: links,
  });

it("says nothing about sources a record does not cite", () => {
  expect(deliveredSourceClosure(observation([]), [])).toBeUndefined();
});

it("reports only what the delivered record cites, not every captured record", () => {
  const uncited = source("uncited");
  expect(deliveredSourceClosure(observation([]), [uncited])).toBeUndefined();
});

it("names a cited record this invocation never held", () => {
  const cited = source("unheld");
  const closure = named(
    deliveredSourceClosure(observation([cited.evidence_id]), []),
  );
  expect(closure).toMatchObject({
    publication: "not_published",
    complete: false,
    records: [],
    omitted_count: 1,
    omitted: [{ evidence_id: cited.evidence_id, reason: "not_captured" }],
  });
  expect(closure.recovery).toBe(
    "No bundle was written, and this invocation retains nothing after exit. Rerun the same command with --evidence_output <new-bundle-path> to save the next result and its available linked records. This is a new observation and may differ.",
  );
});

it("names a captured record it does not carry, and every record that one cites", () => {
  const inner = source("inner");
  const outer = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "fixture_source",
    parameters: {},
    result: { label: "outer" },
    evidenceLinks: [inner.evidence_id],
  });
  const parent = observation([outer.evidence_id]);
  const closure = named(deliveredSourceClosure(parent, [outer, inner]));
  expect(closure.records).toEqual([]);
  expect(closure.omitted_count).toBe(2);
  expect(closure.omitted).toEqual([
    { evidence_id: outer.evidence_id, reason: "not_inlined" },
    { evidence_id: inner.evidence_id, reason: "not_inlined" },
  ]);
});

it("counts identities beyond the listed omissions", () => {
  const cited = Array.from({ length: 70 }, (_, index) =>
    source(`source-${String(index)}`),
  );
  const closure = named(
    deliveredSourceClosure(
      observation(cited.map((record) => record.evidence_id)),
      cited,
    ),
  );
  expect(closure.omitted_count).toBe(70);
  expect(closure.omitted).toHaveLength(64);
});

it("ignores partial observations that are not Evidence", () => {
  expect(
    analysisSourceClosure(
      {
        kind: "partial",
        observation: { not: "evidence" },
        inlineRecords: true,
      },
      [],
    ),
  ).toBeUndefined();
});

it("keeps unavailable source details separate from an empty list", () => {
  const error = new Error("source lookup stopped");
  error.name = "SourceLookupError";
  const captured = new Proxy<Evidence[]>([], {
    get() {
      throw error;
    },
  });
  const complete = observation([source("linked").evidence_id]);
  for (const request of [
    { kind: "delivered", evidence: complete },
    { kind: "partial", observation: complete, inlineRecords: true },
  ] as const) {
    const result = analysisSourceClosure(request, captured);
    expect(result).toMatchObject({
      publication: "not_published",
      complete: false,
      collection_failure: error.name,
    });
    expect(result).not.toHaveProperty("records");
    expect(result?.recovery.includes("--evidence_output")).toBe(
      request.kind === "delivered",
    );
  }
});
