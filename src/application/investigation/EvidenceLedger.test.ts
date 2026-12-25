import { describe, expect, it } from "vitest";

import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import {
  createEvidence,
  type Evidence,
  withEvidenceCallerInputPath,
  withEvidenceProviderSelection,
} from "../../domain/evidence.js";
import { createEvidenceBundle } from "../../domain/evidenceBundle.js";
import { recordUnknownInputSchema } from "../../domain/residualUnknown.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { EvidenceLedger } from "./EvidenceLedger.js";

const TARGET: BinaryTarget = {
  path: "/tmp/fixture",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "mach-o",
  architecture: "arm64",
  availableArchitectures: ["arm64"],
};
const PROVIDER = { id: "fixture", name: "Fixture provider", version: "1" };

const healthEvidence = (target = TARGET) =>
  createEvidence(target, PROVIDER, {
    operation: "health",
    parameters: {},
    result: true,
  });

const unchangedImport = () => ({
  ok: true,
  value: {
    recordsAdded: 0,
    unknownsAdded: 0,
    changed: false,
    replacements: [],
  },
});

const metadataReplacementImport = (previous: Evidence, current: Evidence) => ({
  ok: true,
  value: {
    recordsAdded: 0,
    unknownsAdded: 0,
    changed: true,
    replacements: [{ kind: "metadata", previous, current }],
  },
});

it("updates caller spellings independently while preserving the semantic record", () => {
  const evidence = healthEvidence();
  const original = withEvidenceCallerInputPath(evidence, undefined, {
    operations_path: "./queries",
    other: "./unchanged",
  });
  const ledger = new EvidenceLedger();
  expect(ledger.record(original)).toEqual({ ok: true, value: "added" });

  const importRecord = (record: typeof original) =>
    ledger.import(createEvidenceBundle([record]));
  const expectReplacement = (
    previous: typeof original,
    current: typeof original,
  ) => {
    expect(current.evidence_id).toBe(original.evidence_id);
    expect(importRecord(current)).toEqual(
      metadataReplacementImport(previous, current),
    );
  };

  const selected = withEvidenceCallerInputPath(original, "./selected-alias", {
    operations_path: "./queries",
    other: "./unchanged",
  });
  expectReplacement(original, selected);
  expect(ledger.get(original.evidence_id)?.caller_input_path).toBe(
    "./selected-alias",
  );

  const rebound = withEvidenceCallerInputPath(selected, "./selected-alias", {
    other: "./unchanged",
    operations_path: "./alias/../queries",
  });
  expectReplacement(selected, rebound);
  expect(ledger.get(original.evidence_id)?.caller_input_paths).toEqual({
    operations_path: "./alias/../queries",
    other: "./unchanged",
  });

  const reordered = withEvidenceCallerInputPath(evidence, "./selected-alias", {
    operations_path: "./alias/../queries",
    other: "./unchanged",
  });
  expect(Object.keys(reordered.caller_input_paths ?? {})).toEqual([
    "operations_path",
    "other",
  ]);
  expect(Object.keys(rebound.caller_input_paths ?? {})).toEqual([
    "other",
    "operations_path",
  ]);
  expect(importRecord(reordered)).toMatchObject({
    ok: true,
    value: { changed: false, replacements: [] },
  });
  const unannotated = withEvidenceCallerInputPath(evidence, "./selected-alias");
  expectReplacement(rebound, unannotated);
  expect(ledger.get(original.evidence_id)?.caller_input_paths).toBeUndefined();
});

describe("evidence ledger recording", () => {
  it("keeps operation snapshots ordered and current after ledger changes", () => {
    const ledger = new EvidenceLedger();
    const first = healthEvidence();
    const second = createEvidence(TARGET, PROVIDER, {
      operation: "health",
      parameters: { sequence: 1 },
      result: true,
    });
    const other = createEvidence(TARGET, PROVIDER, {
      operation: "other",
      parameters: {},
      result: true,
    });
    expect(ledger.record(first).ok).toBe(true);
    expect(ledger.record(other).ok).toBe(true);
    const initial = ledger.evidenceInspectionRecords("health");
    expect(initial.records).toEqual([first]);
    expect(ledger.evidenceInspectionRecords("absent").records).toEqual([]);

    expect(ledger.record(second).ok).toBe(true);
    const ordered = ledger
      .evidenceInspectionRecords()
      .records.filter(({ operation }) => operation === "health");
    expect(ordered).toHaveLength(2);
    expect(ledger.evidenceInspectionRecords("health").records).toEqual(ordered);
    expect(initial.records).toEqual([first]);

    const relocated = healthEvidence({
      ...TARGET,
      path: "/relocated/fixture-renamed",
    });
    expect(ledger.import(createEvidenceBundle([relocated]))).toEqual(
      metadataReplacementImport(first, relocated),
    );
    expect(ledger.evidenceInspectionRecords("health").records).toContainEqual(
      relocated,
    );
    ledger.clear();
    expect(ledger.evidenceInspectionRecords("health").records).toEqual([]);
  });

  it("deduplicates and atomically imports bundles", () => {
    const evidence = healthEvidence();
    const ledger = new EvidenceLedger();
    expect(ledger.record(evidence)).toEqual({ ok: true, value: "added" });
    const relocated = healthEvidence({
      ...TARGET,
      path: "/relocated/different-name",
    });
    expect(relocated.evidence_id).toBe(evidence.evidence_id);
    expect(ledger.record(relocated)).toEqual({
      ok: true,
      value: "duplicate",
    });
    const cached = ledger.immutableBundle();
    expect(ledger.import(createEvidenceBundle([evidence]))).toEqual(
      unchangedImport(),
    );
    expect(ledger.immutableBundle()).toBe(cached);
    expect(ledger.export().records).toEqual([evidence]);
    const relocatedBundleRecord = healthEvidence({
      ...TARGET,
      path: "/relocated/fixture-renamed",
    });
    expect(
      ledger.import(createEvidenceBundle([relocatedBundleRecord])),
    ).toEqual(metadataReplacementImport(evidence, relocatedBundleRecord));
    expect(ledger.get(evidence.evidence_id)).toEqual(relocatedBundleRecord);
    const updated = ledger.immutableBundle();
    expect(updated).not.toBe(cached);
    expect(updated.records).toEqual([relocatedBundleRecord]);
    expect(ledger.export().records).toEqual([relocatedBundleRecord]);
    expect(
      ledger.import(createEvidenceBundle([relocatedBundleRecord])),
    ).toEqual(unchangedImport());
    const conflictingBundle = createEvidenceBundle([
      evidence,
      relocatedBundleRecord,
    ]);
    expect(ledger.import(conflictingBundle).ok).toBe(false);
    expect(ledger.get(evidence.evidence_id)).toEqual(relocatedBundleRecord);
  });

  it("does not cache an in-flight export across a same-ID metadata replacement", async () => {
    const first = healthEvidence();
    const records = [
      first,
      ...Array.from({ length: 300 }, (_, index) =>
        createEvidence(TARGET, PROVIDER, {
          operation: "fixture_observation",
          parameters: {},
          result: { index },
        }),
      ),
    ];
    const ledger = new EvidenceLedger();
    for (const record of records) expect(ledger.record(record).ok).toBe(true);
    const pending = ledger.snapshotBundle(
      "export_evidence_bundle",
      new AbortController().signal,
    );
    const relocated = healthEvidence({ ...TARGET, path: "/relocated/fixture" });
    expect(relocated.evidence_id).toBe(first.evidence_id);
    expect(ledger.import(createEvidenceBundle([relocated]))).toEqual(
      metadataReplacementImport(first, relocated),
    );

    const captured = await pending;
    expect(captured).toEqual({
      ok: true,
      value: createEvidenceBundle(records),
    });
    const refreshed = await ledger.snapshotBundle(
      "export_evidence_bundle",
      new AbortController().signal,
    );
    expect(refreshed.ok).toBe(true);
    if (refreshed.ok) {
      expect(refreshed.value.records).toContainEqual(relocated);
      expect(refreshed.value.records).not.toContainEqual(first);
      expect(ledger.immutableBundle()).toBe(refreshed.value);
    }
    await expect(
      ledger.snapshotBundle("export_evidence_bundle", AbortSignal.abort()),
    ).resolves.toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
  });

  it("ignores JSON object key order during imported identity checks", () => {
    const ledger = new EvidenceLedger();
    const ordered = createEvidence(TARGET, PROVIDER, {
      operation: "health",
      parameters: { alpha: 1, beta: 2 },
      result: { alpha: 1, beta: 2 },
    });
    expect(ledger.record(ordered)).toMatchObject({ ok: true, value: "added" });
    const reorderedBundle: unknown = JSON.parse(
      JSON.stringify(
        createEvidenceBundle([
          {
            ...ordered,
            parameters: { beta: 2, alpha: 1 },
            normalized_result: { beta: 2, alpha: 1 },
          },
        ]),
      ),
    );
    expect(ledger.import(reorderedBundle)).toEqual(unchangedImport());
  });

  it("protects borrowed snapshots while preserving detached mutable public reads", () => {
    const evidence = createEvidence(TARGET, PROVIDER, {
      operation: "health",
      parameters: {},
      result: { nested: { value: "original" } },
    });
    const ledger = new EvidenceLedger();
    expect(ledger.record(evidence).ok).toBe(true);
    const borrowed = ledger.forAnalysis(evidence.evidence_id);
    if (borrowed === undefined) throw new Error("Missing recorded Evidence");
    expect(Object.isFrozen(borrowed)).toBe(true);
    expect(Object.isFrozen(borrowed.normalized_result)).toBe(true);
    expect(Reflect.set(borrowed, "operation", "forged")).toBe(false);
    expect(ledger.forAnalysis(evidence.evidence_id)).toBe(borrowed);
    expect(ledger.record(borrowed)).toEqual({ ok: true, value: "duplicate" });
    const detached = ledger.get(evidence.evidence_id);
    if (detached === undefined) throw new Error("Missing detached Evidence");
    expect(Reflect.set(detached, "operation", "forged")).toBe(true);
    expect(ledger.record(detached).ok).toBe(false);
    expect(ledger.forAnalysis(evidence.evidence_id)).toBe(borrowed);
    const snapshot = ledger.immutableBundle();
    expect(snapshot).toEqual(ledger.export());
    expect(snapshot.records[0]).toBe(borrowed);
    expect(Object.isFrozen(snapshot.records)).toBe(true);
    ledger.clear();
    expect(ledger.forAnalysis(evidence.evidence_id)).toBeUndefined();
    expect(ledger.immutableBundle().records).toEqual([]);
    expect(snapshot.records).toEqual([evidence]);
  });
});

describe("evidence ledger metadata imports", () => {
  it("reports and commits metadata replacement when importing unknown history", () => {
    const ledger = new EvidenceLedger();
    const mutation = createEvidence(TARGET, PROVIDER, {
      predicateType: "rea.residual-unknown-mutation",
      operation: "record_unknown",
      parameters: {},
      result: { action: "record", question: "Which path is current?" },
    });
    const created = ledger.recordUnknown(
      recordUnknownInputSchema.parse({
        question: "Which path is current?",
        severity: "high",
        domain: "fixture",
        required_authority: null,
        required_confidence: "derived",
        required_environment: null,
        recommended_probes: [],
        relationships: [],
      }),
      mutation,
    );
    expect(created.ok).toBe(true);
    const relocatedMutation = createEvidence(
      { ...TARGET, path: "/relocated/mutation" },
      PROVIDER,
      {
        predicateType: "rea.residual-unknown-mutation",
        operation: "record_unknown",
        parameters: {},
        result: { action: "record", question: "Which path is current?" },
      },
    );
    expect(relocatedMutation.evidence_id).toBe(mutation.evidence_id);
    const bundle = createEvidenceBundle(
      [relocatedMutation],
      ledger.export().unknowns,
    );

    expect(ledger.import(bundle)).toEqual(
      metadataReplacementImport(mutation, relocatedMutation),
    );
    expect(ledger.get(mutation.evidence_id)).toEqual(relocatedMutation);
    expect(ledger.import(bundle)).toEqual(unchangedImport());
  });

  it("retains more than ten thousand inline evidence records", () => {
    const ledger = new EvidenceLedger();
    for (let index = 0; index < 10_001; index += 1) {
      const record = createEvidence(TARGET, PROVIDER, {
        operation: "health",
        parameters: { index },
        result: true,
      });
      expect(ledger.record(record)).toEqual({ ok: true, value: "added" });
    }
    expect(ledger.export().records).toHaveLength(10_001);
  });

  it("retains an inline Evidence record above 64 MiB", () => {
    const ledger = new EvidenceLedger();
    const record = createEvidence(TARGET, PROVIDER, {
      operation: "health",
      parameters: {},
      result: "x".repeat(64 * 1024 * 1024 + 1),
    });
    expect(ledger.record(record)).toEqual({ ok: true, value: "added" });
    expect(ledger.get(record.evidence_id)).toEqual(record);
  });
});

describe("evidence bundle imports", () => {
  it("classifies an authenticated Evidence record as the wrong import kind", () => {
    const record = healthEvidence();
    const result = new EvidenceLedger().import(record);
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisInputError" },
    });
    if (result.ok) throw new Error("Expected a wrong-kind import failure");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      message: expect.stringContaining(record.evidence_id),
      remediation: {
        action: expect.stringContaining("export_evidence_bundle"),
      },
      details: {
        operation: "import_evidence_bundle",
        issues: [
          {
            path: [],
            reason: "invalid_value",
            observed: { detected_kind: "evidence-record" },
          },
        ],
      },
    });
  });

  it("keeps the ledger refusal short when multiple records fail validation", () => {
    const result = new EvidenceLedger().import({
      ...createEvidenceBundle([]),
      records: [null, null, null],
    });
    if (result.ok) throw new Error("Expected invalid bundle rejection");
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "evidence_integrity_mismatch",
      message: expect.stringContaining("records.0"),
      details: { reason: "Evidence bundle validation failed" },
      remediation: { action: expect.stringContaining("unmodified copy") },
    });
  });

  it("rejects changed semantics under a retained Evidence ID atomically", () => {
    const ledger = new EvidenceLedger();
    const first = createEvidence(TARGET, PROVIDER, {
      operation: "health",
      parameters: {},
      result: true,
      rawResult: { pid: 1 },
    });
    expect(ledger.record(first).ok).toBe(true);
    const bundle = createEvidenceBundle([first]);
    expect(
      ledger.import({
        ...bundle,
        records: [{ ...first, normalized_result: false }],
      }),
    ).toMatchObject({
      ok: false,
      error: { _tag: "EvidenceIntegrityError" },
    });
    expect(ledger.export().records).toEqual([first]);
  });
});

it("reports actual duplicate metadata and preserves retained caller choices", () => {
  const original = withEvidenceCallerInputPath(
    healthEvidence(),
    "./original-alias",
  );
  const ledger = new EvidenceLedger();
  expect(ledger.record(original).ok).toBe(true);
  const supplied = withEvidenceProviderSelection(
    healthEvidence({ ...TARGET, path: "/relocated/fixture" }),
    {
      selection_source: "request",
      candidates: [
        {
          provider: PROVIDER,
          selected: true,
          availability: "available",
          target_support: "supported",
          rejection_codes: [],
        },
      ],
    },
  );
  const changed = ledger.recordWithMetadata(supplied);
  if (!changed.ok) throw changed.error;
  const retained = ledger.forAnalysis(original.evidence_id)!;
  expect(changed.value).toEqual({
    disposition: "duplicate",
    replacements: [{ kind: "metadata", previous: original, current: retained }],
  });
  expect(retained.evidence_id).toBe(original.evidence_id);
  expect(retained.caller_input_path).toBe("./original-alias");
  expect(retained.subject).toMatchObject({ local_path: "/relocated/fixture" });
  expect(retained.provider_selection).toEqual(supplied.provider_selection);
  expect(ledger.recordWithMetadata(supplied)).toEqual({
    ok: true,
    value: { disposition: "duplicate", replacements: [] },
  });
  expect(ledger.recordWithMetadata(original)).toEqual({
    ok: true,
    value: { disposition: "duplicate", replacements: [] },
  });
  expect(ledger.forAnalysis(original.evidence_id)).toBe(retained);
});

it("retains the original record when duplicate metadata exceeds capacity", () => {
  const original = healthEvidence();
  const probe = new EvidenceLedger();
  expect(probe.record(original).ok).toBe(true);
  const ledger = new EvidenceLedger({
    maximumRepresentationBytes: probe.statistics().retainedRepresentationBytes,
  });
  expect(ledger.record(original).ok).toBe(true);
  const supplied = withEvidenceProviderSelection(original, {
    selection_source: "request",
    candidates: [
      {
        provider: PROVIDER,
        selected: true,
        availability: "available",
        target_support: "supported",
        rejection_codes: [],
      },
    ],
  });
  const refused = ledger.recordWithMetadata(supplied);
  expect(refused.ok).toBe(false);
  if (refused.ok) return;
  expect(projectAnalysisError(refused.error)).toMatchObject({
    code: "resource_constraint",
    details: {
      partial_observation: {
        kind: "retained-evidence",
        evidence_id: original.evidence_id,
      },
    },
  });
  expect(ledger.get(original.evidence_id)).toEqual(original);
});
