import { unknownTarget } from "../../domain/targetIdentity.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { expect, it, vi } from "vitest";

import {
  createEvidence,
  isImmutableEvidence,
  type Evidence,
} from "../../domain/evidence.js";
import {
  createEvidenceBundle,
  createImmutableEvidenceBundle,
  isImmutableEvidenceBundle,
} from "../../domain/evidenceBundle.js";
import {
  recordUnknownInputSchema,
  updateUnknownInputSchema,
  type ResidualUnknown,
} from "../../domain/residualUnknown.js";
import { createAnalysisExecutionEvidence } from "../../domain/analysisObservation.js";
import { estimateJsonStorage } from "../JsonAuthenticationHeadroom.js";
import { createWorkflowEvidence } from "../WorkflowEvidence.js";
import { completedOperationEvidence } from "../binary/SessionEvidenceReuse.js";
import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import { ok } from "../../domain/result.js";
import { admitCompletedAnalysis } from "./admitCompletedAnalysis.js";
import { recordEvidenceSources } from "./recordEvidenceSources.js";
import { InvestigationRecords } from "./InvestigationRecords.js";
import { isImmutableJsonSnapshot } from "../../domain/immutableJson.js";

const provider = { id: "fixture", name: "Retention fixture", version: "1" };
const observe = (index: number, path = "/fixture") =>
  createEvidence(
    { path, sha256: "a".repeat(64), format: "file" },
    provider,
    { operation: "health", parameters: { index }, result: { value: index } },
    { immutable: true },
  );
const unknownInput = recordUnknownInputSchema.parse({
  question: "Which observation completes this investigation?",
  severity: "medium",
  domain: "retention-fixture",
  required_authority: null,
  required_confidence: "derived",
  required_environment: null,
  recommended_probes: [],
  relationships: [],
});
const updateInput = (unknown: ResidualUnknown) =>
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
    resolution: unknown.resolution,
  });

const recordCost = (evidence: Evidence): number => {
  const records = new InvestigationRecords({
    maximumRepresentationBytes: Number.MAX_SAFE_INTEGER,
  });
  const result = records.recordEvidence(evidence);
  if (!result.ok) throw result.error;
  return records.statistics().retainedRepresentationBytes;
};

it("returns only authenticated Evidence when a completed record exceeds retention capacity", () => {
  const evidence = observe(7);
  const records = new InvestigationRecords({ maximumRepresentationBytes: 0 });
  const refused = records.recordEvidence(evidence);
  if (refused.ok) throw new Error("Expected retention refusal");
  expect(refused.error._tag).toBe("AnalysisResourceConstraintError");
  expect(refused.error.partialObservation).toEqual({
    kind: "unretained-evidence",
    evidence,
  });
  expect(isImmutableJsonSnapshot(refused.error.partialObservation)).toBe(true);
  expect(records.hasEvidence(evidence.evidence_id)).toBe(false);
  const invalid = records.recordEvidence({
    ...evidence,
    normalized_result: "tampered",
  });
  if (invalid.ok) throw new Error("Expected integrity refusal");
  expect(invalid.error._tag).toBe("EvidenceIntegrityError");
  expect(invalid.error.partialObservation).toBeUndefined();
  const mutable = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "health",
    parameters: {},
    result: { value: 1 },
  });
  const noHeadroom = new InvestigationRecords({
    availableAuthenticationBytes: () => 0,
  }).recordEvidence(mutable);
  if (noHeadroom.ok)
    throw new Error("Expected authentication headroom refusal");
  expect(noHeadroom.error._tag).toBe("AnalysisResourceConstraintError");
  expect(noHeadroom.error.partialObservation).toBeUndefined();
});

it("applies authentication admission to a fresh caller-selected alias", () => {
  const target: BinaryTarget = {
    kind: "executable",
    format: "mach-o",
    architecture: "arm64",
    availableArchitectures: ["arm64"],
    path: "/fixture/target",
    callerInputPath: "/fixture/alias",
    sha256: "a".repeat(64),
  };
  const workflow = createWorkflowEvidence({
    target,
    operation: "binary_overview",
    parameters: {},
    result: { value: 1 },
    upstreamProfile: undefined,
    upstreamLimitations: [],
  });
  const execution = {
    result: { value: 1 },
    rawResult: null,
    provider,
    locations: [],
    limitations: [],
  };
  const constrained = new InvestigationRecords({
    availableAuthenticationBytes: () => 0,
  });
  const admitRecovery = vi.fn(
    constrained.admitRecoveryObservation.bind(constrained),
  );
  const refusedPrimitive = completedOperationEvidence(
    "address_name",
    {},
    execution,
    { target, admitRecovery },
  );
  expect(admitRecovery).toHaveBeenCalledWith(
    expect.objectContaining({ caller_input_path: target.callerInputPath }),
    "address_name",
    expect.anything(),
  );
  if (refusedPrimitive.ok)
    throw new Error(
      "Expected authentication refusal before Evidence construction",
    );
  expect(refusedPrimitive.error._tag).toBe("AnalysisResourceConstraintError");
  expect(refusedPrimitive.error.partialObservation).toBeUndefined();
  expect(constrained.statistics().retainedRepresentationBytes).toBe(0);

  const refusedWorkflow = constrained.recordEvidence(workflow);
  if (refusedWorkflow.ok)
    throw new Error("Expected mutable Evidence authentication refusal");
  expect(refusedWorkflow.error._tag).toBe("AnalysisResourceConstraintError");
  expect(refusedWorkflow.error.partialObservation).toBeUndefined();
  expect(constrained.hasEvidence(workflow.evidence_id)).toBe(false);

  const control = new InvestigationRecords();
  const primitive = completedOperationEvidence("address_name", {}, execution, {
    target,
    admitRecovery: control.admitRecoveryObservation.bind(control),
  });
  if (!primitive.ok) throw primitive.error;
  expect(isImmutableEvidence(primitive.value)).toBe(true);
  for (const evidence of [workflow, primitive.value]) {
    expect(evidence.caller_input_path).toBe(target.callerInputPath);
    expect(control.recordEvidence(evidence)).toEqual(ok("added"));
  }
});

it("admits exact capacity, rejects cumulative growth atomically, and releases accounting on clear", () => {
  const first = observe(1);
  const second = observe(2);
  const maximum = recordCost(first);
  const records = new InvestigationRecords({
    maximumRepresentationBytes: maximum,
  });
  expect(records.recordEvidence(first)).toEqual({ ok: true, value: "added" });
  const before = records.statistics();
  const borrowed = records.evidenceForAnalysis(first.evidence_id);
  expect(records.recordEvidence(borrowed ?? first)).toEqual({
    ok: true,
    value: "duplicate",
  });
  expect(records.statistics()).toEqual(before);
  expect(records.recordEvidence(second)).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisResourceConstraintError",
      resource: "capacity",
      recovery: { measuredExhaustion: true },
    },
  });
  expect(records.statistics()).toEqual(before);
  expect(records.evidenceForAnalysis(first.evidence_id)).toBe(borrowed);
  expect(records.hasEvidence(second.evidence_id)).toBe(false);

  records.clear();
  expect(records.statistics()).toEqual({
    evidenceRecords: 0,
    unknownRevisions: 0,
    unknownHeads: 0,
    retainedRepresentationBytes: 0,
    maximumRepresentationBytes: maximum,
  });
  expect(records.recordEvidence(first)).toEqual({ ok: true, value: "added" });
  expect(records.statistics()).toEqual(before);
});

it("admits complete bundle transactions before committing any new record", () => {
  const first = observe(1);
  const second = observe(2);
  const records = new InvestigationRecords({
    maximumRepresentationBytes: recordCost(first),
  });
  const before = records.statistics();
  expect(
    records.mergeEvidenceBundle(createImmutableEvidenceBundle([first, second])),
  ).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisResourceConstraintError", resource: "capacity" },
  });
  expect(records.statistics()).toEqual(before);
  expect(records.exportEvidenceBundle()).toEqual(createEvidenceBundle([]));

  expect(records.recordEvidence(first).ok).toBe(true);
  const committed = records.statistics();
  expect(
    records.mergeEvidenceBundle(createImmutableEvidenceBundle([first, second]))
      .ok,
  ).toBe(false);
  expect(records.statistics()).toEqual(committed);
  expect(records.hasEvidence(second.evidence_id)).toBe(false);
});

it("accounts metadata replacement deltas and refuses a growing replacement without losing the old owner", () => {
  const small = observe(1, "/small");
  const large = observe(1, `/large/${"x".repeat(8_192)}`);
  const addition = observe(2);
  expect(large.evidence_id).toBe(small.evidence_id);
  const largeCost = recordCost(large);
  expect(recordCost(small) + recordCost(addition)).toBeLessThan(largeCost);

  const records = new InvestigationRecords({
    maximumRepresentationBytes: largeCost,
  });
  expect(records.recordEvidence(large).ok).toBe(true);
  expect(
    records.mergeEvidenceBundle(
      createImmutableEvidenceBundle([small, addition]),
    ),
  ).toMatchObject({ ok: true, value: { recordsAdded: 1, changed: true } });
  expect(
    records.evidenceForAnalysis(small.evidence_id)?.subject?.local_path,
  ).toBe("/small");
  expect(records.statistics().retainedRepresentationBytes).toBe(
    recordCost(small) + recordCost(addition),
  );
  const before = records.statistics();
  expect(
    records.mergeEvidenceBundle(createImmutableEvidenceBundle([large])).ok,
  ).toBe(false);
  expect(records.statistics()).toEqual(before);
  expect(
    records.evidenceForAnalysis(small.evidence_id)?.subject?.local_path,
  ).toBe("/small");
  expect(records.hasEvidence(addition.evidence_id)).toBe(true);
});

it("admits Evidence, mutation and Unknown together and makes exact creation replay zero-growth", () => {
  const source = observe(1);
  const control = new InvestigationRecords();
  const created = control.recordEvidenceWithUnknown(source, unknownInput);
  if (!created.ok) throw created.error;
  const cost = control.statistics().retainedRepresentationBytes;
  const refused = new InvestigationRecords({
    maximumRepresentationBytes: cost - 1,
  });
  expect(refused.recordEvidenceWithUnknown(source, unknownInput)).toMatchObject(
    {
      ok: false,
      error: { _tag: "AnalysisResourceConstraintError", resource: "capacity" },
    },
  );
  expect(refused.statistics()).toMatchObject({
    evidenceRecords: 0,
    unknownRevisions: 0,
    unknownHeads: 0,
    retainedRepresentationBytes: 0,
  });

  const records = new InvestigationRecords({
    maximumRepresentationBytes: cost,
  });
  expect(records.recordEvidenceWithUnknown(source, unknownInput).ok).toBe(true);
  const before = records.statistics();
  expect(records.recordEvidenceWithUnknown(source, unknownInput)).toEqual({
    ok: true,
    value: null,
  });
  expect(records.statistics()).toEqual(before);
  expect(records.statistics()).toMatchObject({
    evidenceRecords: 2,
    unknownRevisions: 1,
    unknownHeads: 1,
  });
});

it("preserves the current Unknown revision and mutation history when an update exceeds capacity", () => {
  const control = new InvestigationRecords();
  const created = control.recordUnknown(unknownInput);
  if (!created.ok) throw created.error;
  const base = control.immutableEvidenceBundle();
  const maximum = control.statistics().retainedRepresentationBytes;
  const records = new InvestigationRecords({
    maximumRepresentationBytes: maximum,
  });
  expect(records.mergeEvidenceBundle(base).ok).toBe(true);
  const before = records.statistics();
  expect(records.updateUnknown(updateInput(created.value))).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisResourceConstraintError", resource: "capacity" },
  });
  expect(records.statistics()).toEqual(before);
  expect(records.listUnknowns()).toEqual([created.value]);
  expect(records.exportEvidenceBundle()).toEqual(base);

  const updated = control.updateUnknown(updateInput(created.value));
  if (!updated.ok) throw updated.error;
  expect(control.statistics()).toMatchObject({
    unknownRevisions: 2,
    unknownHeads: 1,
  });
  expect(
    records.mergeEvidenceBundle(control.immutableEvidenceBundle()).ok,
  ).toBe(false);
  expect(records.statistics()).toEqual(before);
  expect(records.exportEvidenceBundle()).toEqual(base);
});

it("refreshes the immutable bundle after importing and updating Unknown history", () => {
  const source = new InvestigationRecords();
  const created = source.recordUnknown(unknownInput);
  if (!created.ok) throw created.error;

  const records = new InvestigationRecords();
  const retained = observe(41);
  expect(records.recordEvidence(retained).ok).toBe(true);
  const before = records.immutableEvidenceBundle();

  expect(records.mergeEvidenceBundle(source.immutableEvidenceBundle()).ok).toBe(
    true,
  );
  const imported = records.immutableEvidenceBundle();
  expect(imported.records.map((record) => record.evidence_id)).toContain(
    retained.evidence_id,
  );
  expect(imported.records).toHaveLength(2);
  expect(imported.unknowns).toEqual([created.value]);
  expect(records.immutableEvidenceBundle()).toBe(imported);
  expect(before.unknowns).toEqual([]);

  const updated = records.updateUnknown(updateInput(created.value));
  if (!updated.ok) throw updated.error;
  expect(records.immutableEvidenceBundle().unknowns).toEqual([
    created.value,
    updated.value,
  ]);
  expect(imported.unknowns).toEqual([created.value]);
});

it("rejects metadata growth atomically even when the import also carries existing Unknown history", () => {
  const source = observe(1, "/small");
  const control = new InvestigationRecords();
  expect(control.recordEvidenceWithUnknown(source, unknownInput).ok).toBe(true);
  const base = control.immutableEvidenceBundle();
  const records = new InvestigationRecords({
    maximumRepresentationBytes:
      control.statistics().retainedRepresentationBytes,
  });
  expect(records.mergeEvidenceBundle(base).ok).toBe(true);
  const enlarged = observe(1, `/large/${"x".repeat(4_096)}`);
  const replacement = createImmutableEvidenceBundle(
    base.records.map((record) =>
      record.evidence_id === source.evidence_id ? enlarged : record,
    ),
    base.unknowns,
  );
  const before = records.statistics();
  expect(records.mergeEvidenceBundle(replacement).ok).toBe(false);
  expect(records.statistics()).toEqual(before);
  expect(records.exportEvidenceBundle()).toEqual(base);
});

it("borrows authenticated immutable inputs without budgeting nonexistent authentication clones", () => {
  const first = observe(1);
  const second = observe(2);
  const records = new InvestigationRecords({
    availableAuthenticationBytes: () => 0,
  });
  expect(records.recordEvidence(first).ok).toBe(true);
  const bundle = createImmutableEvidenceBundle([first, second]);
  expect(isImmutableEvidenceBundle(bundle)).toBe(true);
  expect(
    isImmutableEvidenceBundle(Object.freeze(createEvidenceBundle([first]))),
  ).toBe(false);
  expect(records.mergeEvidenceBundle(bundle).ok).toBe(true);
  const before = records.statistics();
  expect(records.mergeEvidenceBundle(bundle)).toMatchObject({
    ok: true,
    value: { recordsAdded: 0, unknownsAdded: 0, changed: false },
  });
  expect(records.statistics()).toEqual(before);
  expect(records.recordEvidence(structuredClone(first))).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisResourceConstraintError", resource: "memory" },
  });
  expect(records.mergeEvidenceBundle(structuredClone(bundle))).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisResourceConstraintError", resource: "memory" },
  });
  expect(records.statistics()).toEqual(before);
});

it("reads statistics without asking either bundle-export path to copy retained facts", () => {
  const records = new InvestigationRecords();
  expect(records.recordEvidence(observe(1)).ok).toBe(true);
  const detached = vi
    .spyOn(records, "exportEvidenceBundle")
    .mockImplementation(() => {
      throw new Error("Statistics must not export a detached bundle");
    });
  const borrowed = vi
    .spyOn(records, "immutableEvidenceBundle")
    .mockImplementation(() => {
      throw new Error("Statistics must not construct a borrowed bundle");
    });
  expect(records.statistics()).toMatchObject({
    evidenceRecords: 1,
    unknownHeads: 0,
  });
  expect(detached).not.toHaveBeenCalled();
  expect(borrowed).not.toHaveBeenCalled();
});

it("preserves the completed observation's path when a retained semantic ID has different display metadata", () => {
  const earlier = observe(7, "/original/file");
  const current = observe(7, "/selected/file");
  expect(current.evidence_id).toBe(earlier.evidence_id);
  const records = new InvestigationRecords({
    maximumRepresentationBytes: recordCost(earlier),
  });
  expect(records.recordEvidence(earlier).ok).toBe(true);
  const result = recordEvidenceSources(
    records.recordEvidence.bind(records),
    [observe(8)],
    {
      evidence: current,
      evidenceForAnalysis: records.evidenceForAnalysis.bind(records),
    },
  );
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected source publication failure");
  expect(result.error.sourcePublicationRecovery?.completed).toMatchObject({
    kind: "unretained-evidence",
    evidence: {
      evidence_id: current.evidence_id,
      subject: { local_path: "/selected/file" },
    },
  });
});

it("accounts for the generated subject limitation before admitting a subjectless observation", () => {
  const observation = {
    provider,
    result: { value: 1 },
    rawResult: null,
    limitations: ["source limit"],
    locations: [],
    subject: null,
  } as const;
  let admitted: ReturnType<typeof estimateJsonStorage> | undefined;
  const result = admitCompletedAnalysis("health", {}, observation, {
    admit: (input, _operation, additional) => {
      const estimate = estimateJsonStorage(input);
      admitted = {
        valueBytes: estimate.valueBytes + additional.valueBytes,
        serializedUtf16Bytes:
          estimate.serializedUtf16Bytes + additional.serializedUtf16Bytes,
      };
      return ok(undefined);
    },
  });
  expect(result.ok).toBe(true);
  const actual = estimateJsonStorage(
    createAnalysisExecutionEvidence("health", {}, observation, "observed"),
  );
  expect(admitted?.valueBytes).toBeGreaterThanOrEqual(actual.valueBytes);
  expect(admitted?.serializedUtf16Bytes).toBeGreaterThanOrEqual(
    actual.serializedUtf16Bytes,
  );
});

it("names how the retention allowance is set, reported and released when it is exhausted", () => {
  const records = new InvestigationRecords({
    maximumRepresentationBytes: recordCost(observe(8)),
  });
  const first = records.recordEvidence(observe(11));
  if (!first.ok) throw first.error;
  const refused = records.recordEvidence(observe(8));
  if (refused.ok) throw new Error("Expected retention refusal");
  const projected = projectAnalysisError(refused.error);
  expect(projected.code).toBe("resource_constraint");
  expect(projected.details).toMatchObject({
    reason:
      "The investigation's retained representation allowance is exhausted.",
    reported_limits: { maximum_representation_bytes: recordCost(observe(8)) },
  });
  for (const fact of [
    "export_evidence_bundle",
    "reset_investigation",
    "NODE_OPTIONS=--max-old-space-size",
    "delivery.cli_retained_evidence_bytes",
    "binary_session",
  ])
    expect(projected.remediation.action).toContain(fact);

  const invocation = projectAnalysisError(refused.error, "invocation");
  for (const fact of [
    "maximum_representation_bytes",
    "NODE_OPTIONS=--max-old-space-size",
    "delivery.cli_retained_evidence_bytes",
  ])
    expect(invocation.remediation.action).toContain(fact);
  for (const tool of [
    "export_evidence_bundle",
    "reset_investigation",
    "binary_session",
  ])
    expect(invocation.remediation.action).not.toContain(tool);
});

it("does not offer a same-call retry for a record larger than the whole allowance", () => {
  const evidence = observe(9);
  const fits = new InvestigationRecords({
    maximumRepresentationBytes: recordCost(evidence),
  });
  expect(fits.recordEvidence(evidence)).toEqual({ ok: true, value: "added" });

  const fullBefore = new InvestigationRecords({
    maximumRepresentationBytes: recordCost(evidence),
  });
  const first = fullBefore.recordEvidence(observe(10));
  if (!first.ok) throw first.error;
  const exhausted = fullBefore.recordEvidence(evidence);
  if (exhausted.ok) throw new Error("Expected retention refusal");
  expect(projectAnalysisError(exhausted.error)).toMatchObject({
    retryable: true,
    retry_class: "same_call",
  });

  const tooSmall = new InvestigationRecords({
    maximumRepresentationBytes: recordCost(evidence) - 1,
  });
  const oversized = tooSmall.recordEvidence(evidence);
  if (oversized.ok) throw new Error("Expected retention refusal");
  const projected = projectAnalysisError(oversized.error);
  expect(projected).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    retry_class: "change_first",
  });
  expect(projected.remediation.action).toContain(
    "cannot fit the whole allowance",
  );
  expect(projected.remediation.action).toContain("restart REA");
  expect(projected.remediation.action).toContain(
    "semantic_analysis structure-only",
  );

  const invocation = projectAnalysisError(oversized.error, "invocation");
  expect(invocation).toMatchObject({
    retryable: false,
    retry_class: "change_first",
  });
  expect(invocation.remediation.action).toContain(
    "cannot fit the whole allowance",
  );
  expect(invocation.remediation.action).toContain("next REA invocation");
  expect(invocation.remediation.action).toContain(
    "--semantic-analysis structure-only",
  );
  expect(invocation.remediation.action).not.toContain("reset_investigation");
});

it("does not offer a same-call retry when the request cannot fit an empty investigation", () => {
  const large = createEvidence(
    { path: "/fixture", sha256: "a".repeat(64), format: "file" },
    provider,
    {
      operation: "health",
      parameters: {},
      result: { values: Array.from({ length: 4096 }, (_, index) => index) },
    },
    { immutable: true },
  );
  const maximum = recordCost(large) - 1;
  const records = new InvestigationRecords({
    maximumRepresentationBytes: maximum,
  });
  const earlier = records.recordEvidence(observe(12));
  if (!earlier.ok) throw earlier.error;
  const refused = records.recordEvidence(large);
  if (refused.ok) throw new Error("Expected retention refusal");
  const projected = projectAnalysisError(refused.error);
  const reported = (
    projected.details as {
      reported_limits: { requested_delta_bytes: number };
    }
  ).reported_limits;
  expect(reported.requested_delta_bytes).toBeLessThan(maximum);
  expect(projected).toMatchObject({
    code: "resource_constraint",
    retryable: false,
    retry_class: "change_first",
  });
  expect(projected.remediation.action).toContain("empty investigation");
  expect(
    projectAnalysisError(refused.error, "invocation").remediation.action,
  ).not.toContain("reset_investigation");

  records.clear();
  expect(records.recordEvidence(large).ok).toBe(false);
});
