import { unknownTarget } from "../../domain/targetIdentity.js";
import { createHash } from "node:crypto";

import canonicalize from "canonicalize";
import { describe, expect, it } from "vitest";

import { EvidenceLedger } from "./EvidenceLedger.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import {
  createEvidence,
  withEvidenceCallerInputPath,
} from "../../domain/evidence.js";
import {
  createEvidenceBundle,
  parseEvidenceBundle,
  serializeEvidenceBundle,
} from "../../domain/evidenceBundle.js";
import {
  createResidualUnknown,
  recordUnknownInputSchema,
  updateUnknownInputSchema,
  type RecordUnknownInput,
  type ResidualUnknown,
} from "../../domain/residualUnknown.js";

const provider = { id: "fixture", name: "Fixture", version: "1" };
const evidence = (
  label: string,
  confidence: "observed" | "derived" | "inferred" = "derived",
) =>
  createEvidence(unknownTarget("not-observed"), provider, {
    operation: label,
    parameters: {},
    result: { label },
    confidence,
    authority:
      confidence === "observed" ? "controlled-replay" : "analyst-inference",
    environment:
      confidence === "observed"
        ? {
            id: "fixture-linux",
            platform: "linux",
            architecture: "x86_64",
            isolation: "process",
          }
        : null,
  });
const input = (
  question: string,
  overrides: Partial<RecordUnknownInput> = {},
): RecordUnknownInput =>
  recordUnknownInputSchema.parse({
    question,
    severity: "high",
    domain: "protocol",
    required_authority: "controlled-replay",
    required_confidence: "observed",
    required_environment: null,
    recommended_probes: [],
    relationships: [],
    ...overrides,
  });
const mutation = (label: string) => evidence(`mutation-${label}`);
const expectHistoryConflict = (
  error: import("../../domain/analysisErrorBase.js").AnalysisError,
  unknownId: string,
) => {
  expect(projectAnalysisError(error)).toMatchObject({
    code: "evidence_integrity_mismatch",
    retryable: false,
    message: expect.stringContaining("conflicts with a revision retained"),
    remediation: { action: expect.stringContaining("cannot reconcile") },
    details: {
      reason: "Conflicting unknown revision",
      diagnostics: { unknown_id: unknownId, revision: 2 },
    },
  });
};
const update = (
  unknown: ResidualUnknown,
  overrides: Readonly<Record<string, unknown>> = {},
) =>
  updateUnknownInputSchema.parse({
    unknown_id: unknown.unknown_id,
    expected_revision: unknown.revision,
    status: "investigating",
    severity: unknown.severity,
    supporting_evidence_ids: unknown.supporting_evidence_ids,
    contradicting_evidence_ids: unknown.contradicting_evidence_ids,
    required_authority: unknown.required_authority,
    required_confidence: unknown.required_confidence,
    required_environment: unknown.required_environment,
    recommended_probes: unknown.recommended_probes,
    relationships: unknown.relationships,
    resolution: null,
    ...overrides,
  });

it.each(["records", "history"] as const)(
  "checks an admissible %s import without committing records or accounting",
  (kind) => {
    const store = new EvidenceLedger();
    const source = new EvidenceLedger();
    expect(store.record(evidence("existing")).ok).toBe(true);
    expect(source.record(evidence("incoming")).ok).toBe(true);
    if (kind === "history")
      expect(
        source.recordUnknown(
          input("Is the incoming record complete?"),
          mutation("open"),
        ).ok,
      ).toBe(true);
    const before = store.immutableBundle();
    const statistics = store.statistics();
    const incoming = source.immutableBundle();
    expect(store.checkImport(incoming)).toEqual({ ok: true, value: null });
    expect(store.immutableBundle()).toBe(before);
    expect(store.export()).toEqual(before);
    expect(store.statistics()).toEqual(statistics);
    expect(store.import(incoming)).toMatchObject({
      ok: true,
      value: { changed: true, unknownsAdded: kind === "history" ? 1 : 0 },
    });
  },
);

it.each(["record", "atomic"] as const)(
  "reports the current head revision when %s creation collides after an update",
  (mode) => {
    const store = new EvidenceLedger();
    const request = input(
      "Does duplicate recovery retain the current revision?",
    );
    const created = store.recordUnknown(request, mutation("created"));
    if (!created.ok) throw created.error;
    const updated = store.updateUnknown(
      update(created.value),
      mutation("updated"),
    );
    if (!updated.ok) throw updated.error;
    const before = store.export();
    const duplicate =
      mode === "record"
        ? store.recordUnknown(request, mutation("duplicate"))
        : store.recordWithUnknown(
            evidence("addition"),
            request,
            mutation("duplicate"),
          );
    expect(duplicate.ok).toBe(false);
    if (duplicate.ok)
      throw new Error("expected duplicate creation to be refused");
    expect(projectAnalysisError(duplicate.error).details).toMatchObject({
      reason: "already-exists",
      existing_unknown_id: updated.value.unknown_id,
      current_revision: updated.value.revision,
    });
    expect(store.export()).toEqual(before);
  },
);

describe("residual unknown registry reads and identity", () => {
  it("seals mutation Evidence without freezing caller-owned inputs", () => {
    const store = new EvidenceLedger();
    const recordMutation = mutation("mutable-record-mutation");
    const recorded = store.recordUnknown(
      input("Does record mutation evidence stay stable?"),
      recordMutation,
    );
    if (!recorded.ok) throw recorded.error;

    const updateMutation = mutation("mutable-update-mutation");
    const updated = store.updateUnknown(update(recorded.value), updateMutation);
    if (!updated.ok) throw updated.error;
    const atomicEvidence = evidence("mutable-atomic-evidence");
    const atomicMutation = mutation("mutable-atomic-mutation");
    const atomicallyRecorded = store.recordWithUnknown(
      atomicEvidence,
      input("Does atomic evidence stay stable?"),
      atomicMutation,
    );
    if (!atomicallyRecorded.ok) throw atomicallyRecorded.error;

    for (const callerEvidence of [
      recordMutation,
      updateMutation,
      atomicEvidence,
      atomicMutation,
    ]) {
      expect(Object.isFrozen(callerEvidence)).toBe(false);
      const retained = store.forAnalysis(callerEvidence.evidence_id);
      if (retained === undefined) throw new Error("Missing retained Evidence");
      const originalResult = structuredClone(retained.normalized_result);
      expect(Object.isFrozen(retained)).toBe(true);
      Reflect.set(callerEvidence, "operation", "caller mutation");
      expect(
        Reflect.set(
          callerEvidence.normalized_result as object,
          "label",
          "caller nested mutation",
        ),
      ).toBe(true);
      expect(retained.operation).not.toBe("caller mutation");
      expect(retained.normalized_result).toEqual(originalResult);
    }
  });

  it("merges record-only bundles without changing retained unknown history", () => {
    const store = new EvidenceLedger();
    const created = store.recordUnknown(
      input("Does a later record preserve this unknown?"),
      mutation("record-only-import"),
    );
    expect(created.ok).toBe(true);
    const originalUnknowns = store.export().unknowns;
    const addition = evidence("record-only-addition");
    const bundle = createEvidenceBundle([addition]);

    expect(store.import(bundle)).toEqual({
      ok: true,
      value: {
        recordsAdded: 1,
        unknownsAdded: 0,
        changed: true,
        replacements: [],
      },
    });
    expect(store.export().unknowns).toEqual(originalUnknowns);
    expect(store.import(bundle)).toEqual({
      ok: true,
      value: {
        recordsAdded: 0,
        unknownsAdded: 0,
        changed: false,
        replacements: [],
      },
    });
  });
});

describe("residual unknown dependency histories", () => {
  it("imports a valid dependency chain deeper than the JavaScript call stack", () => {
    const records = [];
    const unknowns: ResidualUnknown[] = [];
    let previousId: string | undefined;
    for (let index = 0; index < 10_000; index += 1) {
      const mutationEvidence = mutation(`deep-chain-${index}`);
      records.push(mutationEvidence);
      const relationships =
        previousId === undefined
          ? []
          : [{ type: "depends-on" as const, unknown_id: previousId }];
      const unknown = createResidualUnknown(
        input(`Does chain item ${index} meet the expected state?`, {
          domain: "chain-profile",
          required_authority: null,
          relationships,
        }),
        mutationEvidence.evidence_id,
        null,
      );
      unknowns.push(unknown);
      previousId = unknown.unknown_id;
    }
    const bundle = createEvidenceBundle(records, unknowns);
    const store = new EvidenceLedger();

    expect(store.import(bundle)).toEqual({
      ok: true,
      value: {
        recordsAdded: 10_000,
        unknownsAdded: 10_000,
        changed: true,
        replacements: [],
      },
    });
    expect(store.export()).toEqual(bundle);
  });

  it("returns detached unknowns and evidence bundles from every read surface", () => {
    const store = new EvidenceLedger();
    expect(store.record(evidence("detached-record")).ok).toBe(true);
    const created = store.recordUnknown(
      input("Does detached state remain intact?"),
      mutation("detached-unknown"),
    );
    if (!created.ok) throw created.error;

    expect(Reflect.set(created.value, "status", "resolved")).toBe(true);
    const [listed] = store.listUnknowns();
    if (listed === undefined) throw new Error("Missing listed unknown");
    expect(listed.status).toBe("open");
    expect(Reflect.set(listed, "status", "resolved")).toBe(true);
    const verified = store.verifyUnknownResolution(created.value.unknown_id);
    if (!verified.ok) throw verified.error;
    expect(verified.value.unknown.status).toBe("open");
    expect(Reflect.set(verified.value.unknown, "status", "resolved")).toBe(
      true,
    );

    const exported = store.export();
    const exportedRecord = exported.records.find(
      ({ operation }) => operation === "detached-record",
    );
    if (exportedRecord === undefined)
      throw new Error("Missing exported record");
    expect(Reflect.set(exportedRecord, "operation", "forged")).toBe(true);
    expect(store.export().records.map(({ operation }) => operation)).toContain(
      "detached-record",
    );
    expect(
      store.verifyUnknownResolution(created.value.unknown_id),
    ).toMatchObject({
      ok: true,
      value: { valid: false, unknown: { status: "open" } },
    });
  });

  it("derives stable IDs, filters heads, and rejects duplicate creation", () => {
    const store = new EvidenceLedger();
    const first = store.recordUnknown(
      input("  Is branch live?  "),
      mutation("one"),
    );
    if (!first.ok) throw first.error;
    expect(first.value.unknown_id).toMatch(/^unk_[a-f0-9]{64}$/u);
    expect(first.value.revision).toBe(1);
    expect(store.listUnknowns({ severity: "high" })).toHaveLength(1);
    expect(store.listUnknowns({ status: "resolved" })).toEqual([]);
    const duplicate = store.recordUnknown(
      input("Is branch live?"),
      mutation("two"),
    );
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok)
      expect(duplicate.error._tag).toBe("UnknownRegistryError");
    const mutationId = `ev_${"a".repeat(64)}`;
    const normalized = createResidualUnknown(
      input("A   scoped question"),
      mutationId,
      "0".repeat(64),
    );
    expect(
      createResidualUnknown(
        input("A scoped question"),
        mutationId,
        "0".repeat(64),
      ).unknown_id,
    ).toBe(normalized.unknown_id);
    expect(
      createResidualUnknown(
        input("A scoped question"),
        mutationId,
        "1".repeat(64),
      ).unknown_id,
    ).not.toBe(normalized.unknown_id);
  });
});

it("pages combined Unknown filters in ID order and sees revised heads", () => {
  const store = new EvidenceLedger();
  const rows = Array.from({ length: 12 }, (_, index) => {
    const result = store.recordUnknown(
      input(`Question ${String(index)}`, {
        domain: index < 8 ? "protocol" : "other",
        severity: index % 2 === 0 ? "high" : "low",
      }),
      mutation(`page-${String(index)}`),
    );
    if (!result.ok) throw result.error;
    return result.value;
  });
  const matches = [rows[0]!, rows[2]!, rows[4]!, rows[6]!].sort((left, right) =>
    left.unknown_id.localeCompare(right.unknown_id),
  );
  const query = {
    status: "open",
    severity: "high",
    domain: "protocol",
  } as const;
  expect(store.listUnknownsPage({ ...query, offset: 1, limit: 1 })).toEqual({
    items: matches.slice(1, 2),
    total: 4,
    offset: 1,
    next_offset: 2,
  });
  for (const offset of [4, 9]) {
    expect(store.listUnknownsPage({ ...query, offset, limit: 1 })).toEqual({
      items: [],
      total: 4,
      offset,
      next_offset: null,
    });
  }
  expect(
    store.updateUnknown(update(matches[0]!), mutation("page-revision")).ok,
  ).toBe(true);
  expect(store.listUnknownsPage({ ...query, limit: 1 })).toEqual({
    items: matches.slice(1, 2),
    total: 3,
    offset: 0,
    next_offset: 1,
  });
  expect(
    store.listUnknowns({ ...query, status: "investigating" }),
  ).toMatchObject([{ unknown_id: matches[0]!.unknown_id, revision: 2 }]);
  expect(store.listUnknownsPage(query).total).toBe(3);

  const other = new EvidenceLedger();
  const added = other.recordUnknown(
    input("Question imported into the current filter"),
    mutation("page-import"),
  );
  if (!added.ok) throw added.error;
  expect(store.import(other.export()).ok).toBe(true);
  const afterImport = store.listUnknownsPage(query);
  expect(afterImport.items.map(({ unknown_id }) => unknown_id)).toEqual(
    [added.value, ...matches.slice(1)]
      .map(({ unknown_id }) => unknown_id)
      .sort(),
  );
  expect(afterImport.total).toBe(4);
  store.clear();
  expect(store.listUnknownsPage(query)).toEqual({
    items: [],
    total: 0,
    offset: 0,
    next_offset: null,
  });
});

describe("residual unknown registry resolution and history", () => {
  it("rejects inference for observed resolution, then accepts matching live evidence", () => {
    const store = new EvidenceLedger();
    const inferred = evidence("inference", "inferred");
    expect(store.record(inferred).ok).toBe(true);
    const created = store.recordUnknown(
      input("Does replay confirm response?", {
        supporting_evidence_ids: [inferred.evidence_id],
        required_environment: {
          id: "fixture-linux",
          platform: "linux",
          architecture: "x86_64",
          isolation: "process",
        },
      }),
      mutation("create-resolution"),
    );
    if (!created.ok) throw created.error;
    const invalid = store.updateUnknown(
      update(created.value, {
        status: "resolved",
        resolution: {
          disposition: "verified",
          rationale: "Inference alone is insufficient.",
          evidence_ids: [inferred.evidence_id],
        },
      }),
      mutation("invalid-resolution"),
    );
    expect(invalid.ok).toBe(false);
    expect(store.listUnknowns()[0]?.revision).toBe(1);

    const observed = evidence("replay", "observed");
    expect(store.record(observed).ok).toBe(true);
    const valid = store.updateUnknown(
      update(created.value, {
        status: "resolved",
        supporting_evidence_ids: [inferred.evidence_id, observed.evidence_id],
        resolution: {
          disposition: "verified",
          rationale: "Controlled replay directly observed response.",
          evidence_ids: [observed.evidence_id],
        },
      }),
      mutation("valid-resolution"),
    );
    expect(valid.ok).toBe(true);
    if (valid.ok)
      expect(store.verifyUnknownResolution(valid.value.unknown_id)).toEqual({
        ok: true,
        value: { valid: true, truthVerified: true, unknown: valid.value },
      });
  });

  it("rejects broken references, dependency cycles, deletion, and tampering", () => {
    const store = new EvidenceLedger();
    const first = store.recordUnknown(input("First?"), mutation("first"));
    if (!first.ok) throw first.error;
    const second = store.recordUnknown(
      input("Second?", {
        relationships: [
          { type: "depends-on", unknown_id: first.value.unknown_id },
        ],
      }),
      mutation("second"),
    );
    if (!second.ok) throw second.error;
    const cycle = store.updateUnknown(
      update(first.value, {
        relationships: [
          { type: "depends-on", unknown_id: second.value.unknown_id },
        ],
      }),
      mutation("cycle"),
    );
    expect(cycle.ok).toBe(false);

    const bundle = store.export();
    expect(parseEvidenceBundle(bundle)).toEqual(bundle);
    expect(serializeEvidenceBundle(bundle)).toBe(
      serializeEvidenceBundle(
        createEvidenceBundle(
          [...bundle.records].reverse(),
          [...bundle.unknowns].reverse(),
        ),
      ),
    );
    expect(() =>
      parseEvidenceBundle({ ...bundle, records: bundle.records.slice(1) }),
    ).toThrow(/missing evidence/u);
    expect(() =>
      parseEvidenceBundle({
        ...bundle,
        unknowns: bundle.unknowns.map((unknown, index) =>
          index === 0 ? { ...unknown, question: "tampered" } : unknown,
        ),
      }),
    ).toThrow(
      expect.objectContaining({
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: ["unknowns", 0, "unknown_id"],
            code: "custom",
          }),
        ]),
      }),
    );
  });

  it.each(["synchronous", "cooperative"] as const)(
    "merges independent histories and rejects divergent heads atomically during %s import",
    (mode) => {
      const merge = (
        ledger: EvidenceLedger,
        bundle: ReturnType<EvidenceLedger["export"]>,
      ) => {
        if (mode === "synchronous") return ledger.import(bundle);
        const before = ledger.export();
        const steps = ledger.importSteps(bundle);
        let step = steps.next();
        while (!step.done) {
          expect(ledger.export()).toEqual(before);
          step = steps.next();
        }
        return step.value;
      };
      const left = new EvidenceLedger();
      const right = new EvidenceLedger();
      expect(left.recordUnknown(input("Left?"), mutation("left")).ok).toBe(
        true,
      );
      expect(right.recordUnknown(input("Right?"), mutation("right")).ok).toBe(
        true,
      );
      const leftThenRight = new EvidenceLedger();
      const rightThenLeft = new EvidenceLedger();
      expect(merge(leftThenRight, left.export()).ok).toBe(true);
      expect(merge(leftThenRight, right.export()).ok).toBe(true);
      expect(merge(rightThenLeft, right.export()).ok).toBe(true);
      expect(merge(rightThenLeft, left.export()).ok).toBe(true);
      expect(serializeEvidenceBundle(leftThenRight.export())).toBe(
        serializeEvidenceBundle(rightThenLeft.export()),
      );

      const base = new EvidenceLedger();
      const created = base.recordUnknown(input("Divergent?"), mutation("base"));
      if (!created.ok) throw created.error;
      const source = withEvidenceCallerInputPath(
        evidence("shared-source"),
        "./original",
      );
      expect(base.record(source).ok).toBe(true);
      const branch = new EvidenceLedger();
      expect(merge(branch, base.export()).ok).toBe(true);
      expect(
        merge(
          branch,
          createEvidenceBundle([
            withEvidenceCallerInputPath(source, "./relocated"),
          ]),
        ).ok,
      ).toBe(true);
      expect(
        base.updateUnknown(update(created.value), mutation("branch-left")).ok,
      ).toBe(true);
      expect(
        branch.updateUnknown(
          update(created.value, { severity: "critical" }),
          mutation("branch-right"),
        ).ok,
      ).toBe(true);
      const before = serializeEvidenceBundle(base.export());
      const conflict = merge(base, branch.export());
      if (conflict.ok) throw new Error("Expected divergent history refusal");
      expectHistoryConflict(conflict.error, created.value.unknown_id);
      expect(base.get(source.evidence_id)?.caller_input_path).toBe(
        "./original",
      );
      expect(serializeEvidenceBundle(base.export())).toBe(before);
    },
  );
});

describe("residual unknown imported identity", () => {
  it("rejects a rehashed wrong ID atomically and accepts valid history", () => {
    const store = new EvidenceLedger();
    const created = store.recordUnknown(
      input("Stable question?"),
      mutation("stable"),
    );
    if (!created.ok) throw created.error;
    const initialBundle = store.export();
    const mutationEvidenceId = created.value.mutation_evidence_ids[0];
    if (mutationEvidenceId === undefined)
      throw new Error("Missing mutation Evidence ID");
    const otherId = createResidualUnknown(
      input("Different question?"),
      mutationEvidenceId,
      created.value.scope_digest,
    ).unknown_id;
    const { revision_digest: _revisionDigest, ...revision } = created.value;
    const incorrectIdentity = { ...revision, unknown_id: otherId };
    const encoded = canonicalize(incorrectIdentity);
    if (encoded === undefined) throw new Error("Could not encode revision");
    const tampered = {
      ...incorrectIdentity,
      revision_digest: createHash("sha256").update(encoded).digest("hex"),
    };
    const invalidBundle = createEvidenceBundle(initialBundle.records, [
      tampered,
    ]);
    const before = serializeEvidenceBundle(initialBundle);

    expect(() => parseEvidenceBundle(invalidBundle)).toThrow(
      expect.objectContaining({
        issues: [
          expect.objectContaining({
            path: ["unknowns", 0, "unknown_id"],
            code: "custom",
          }),
        ],
      }),
    );
    expect(store.import(invalidBundle).ok).toBe(false);
    expect(serializeEvidenceBundle(store.export())).toBe(before);

    expect(
      store.updateUnknown(update(created.value), mutation("stable-update")).ok,
    ).toBe(true);
    const validHistory = store.export();
    const imported = new EvidenceLedger();
    expect(imported.import(validHistory).ok).toBe(true);
    expect(imported.export()).toEqual(validHistory);
  });
});
