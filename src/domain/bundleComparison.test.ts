import { unknownTarget } from "./targetIdentity.js";
import { describe, expect, it } from "vitest";

import {
  bundleComparisonInputSchema,
  bundleComparisonResultSchema,
  compareBundles,
} from "./bundleComparison.js";
import { AnalysisInputError } from "./analysisErrorCore.js";
import { createEvidence, type Evidence } from "./evidence.js";
import { createEvidenceBundle } from "./evidenceBundle.js";
import {
  createResidualUnknown,
  recordUnknownInputSchema,
  updateResidualUnknown,
  updateUnknownInputSchema,
} from "./residualUnknown.js";

const PROVIDER = { id: "fixture", name: "Fixture", version: "1" } as const;
const evidence = (label: string) =>
  createEvidence(unknownTarget("not-observed"), PROVIDER, {
    operation: "observe",
    parameters: { label },
    result: { label },
    confidence: "derived",
    authority: "analyst-inference",
  });

const evidencePair = (left: Evidence, right: Evidence) => ({
  left_evidence_id: left.evidence_id,
  right_evidence_id: right.evidence_id,
});

describe("bundle comparison explicit cross-pairs", () => {
  it("accounts for every unpaired occurrence after cross-pairing shared records", () => {
    const first = evidence("first-cross-pair");
    const second = evidence("second-cross-pair");
    const unchanged = evidence("unchanged-cross-pair");
    const bundle = createEvidenceBundle([first, second, unchanged]);
    const result = compareBundles(bundle, bundle, [
      evidencePair(first, second),
    ]);
    expect(result.summary).toMatchObject({
      records_unchanged: 1,
      records_changed: 1,
      records_added: 0,
      records_removed: 0,
      unresolved: 2,
    });
    expect(result.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          classification: "unknown",
          conclusion_kind: "unresolved_branch",
          left_evidence_ids: [second.evidence_id],
        }),
        expect.objectContaining({
          classification: "unknown",
          conclusion_kind: "unresolved_branch",
          right_evidence_ids: [first.evidence_id],
        }),
      ]),
    );
    expect(result.status).toBe("unknown");
    expect(result.changes).toHaveLength(3);
    const changedOrUnknown = result.changes.filter(
      ({ entity }) => entity === "evidence",
    );
    expect(
      result.summary.records_unchanged +
        changedOrUnknown.flatMap(({ left_evidence_ids }) => left_evidence_ids)
          .length,
    ).toBe(bundle.records.length);
    expect(
      result.summary.records_unchanged +
        changedOrUnknown.flatMap(({ right_evidence_ids }) => right_evidence_ids)
          .length,
    ).toBe(bundle.records.length);
  });
});

describe("bundle comparison", () => {
  it("accepts long caller-selected bundle paths", () => {
    const path = `/${"deep/".repeat(1_000)}bundle.json`;
    expect(
      bundleComparisonInputSchema.parse({
        left_bundle_path: path,
        right_bundle_path: path,
      }),
    ).toMatchObject({ left_bundle_path: path, right_bundle_path: path });
  });

  it("returns unchanged only for equal canonical bundles", () => {
    const first = evidence("first");
    const second = evidence("second");
    const left = createEvidenceBundle([first, second]);
    const right = createEvidenceBundle([second, first]);
    const result = compareBundles(left, right);
    expect(bundleComparisonResultSchema.parse(result)).toMatchObject({
      status: "unchanged",
      summary: {
        records_unchanged: 2,
        records_added: 0,
        records_removed: 0,
        unresolved: 0,
      },
      changes: [],
    });
    expect(result.left_bundle_sha256).toBe(result.right_bundle_sha256);
  });

  it("classifies explicit pairs and leaves one-sided membership unresolved", () => {
    const oldRecord = evidence("old");
    const newRecord = evidence("new");
    const removed = evidence("removed");
    const added = evidence("added");
    const left = createEvidenceBundle([oldRecord, removed]);
    const right = createEvidenceBundle([newRecord, added]);
    const pairs = [evidencePair(oldRecord, newRecord)];
    const first = compareBundles(left, right, pairs);
    const repeated = compareBundles(left, right, pairs);
    expect(first).toEqual(repeated);
    expect(first).toMatchObject({
      status: "unknown",
      summary: {
        records_added: 0,
        records_removed: 0,
        records_changed: 1,
        unresolved: 2,
      },
      changes: expect.arrayContaining([
        expect.objectContaining({ classification: "changed" }),
        expect.objectContaining({
          classification: "unknown",
          conclusion_kind: "unresolved_branch",
        }),
      ]),
    });
    expect(first.changes).toHaveLength(3);
    expect(first.limitations).toContainEqual(
      expect.stringMatching(
        /no inventory completeness marker.*membership remains unknown/i,
      ),
    );
  });

  it("returns more than 500 changes without a display-page ceiling", () => {
    const records = Array.from({ length: 501 }, (_, index) =>
      evidence(`record-${String(index)}`),
    );
    const result = compareBundles(
      createEvidenceBundle([]),
      createEvidenceBundle(records),
    );
    expect(result.changes).toHaveLength(501);
    expect(bundleComparisonResultSchema.parse(result).changes).toHaveLength(
      501,
    );
  });

  it("rejects missing and non-bijective explicit pairs", () => {
    const leftRecord = evidence("left");
    const rightRecord = evidence("right");
    const left = createEvidenceBundle([leftRecord]);
    const right = createEvidenceBundle([rightRecord]);
    expect(() =>
      compareBundles(left, right, [
        evidencePair(evidence("missing"), rightRecord),
      ]),
    ).toThrow(AnalysisInputError);
    expect(() =>
      compareBundles(left, right, [
        evidencePair(leftRecord, rightRecord),
        evidencePair(leftRecord, rightRecord),
      ]),
    ).toThrow(AnalysisInputError);
    expect(() =>
      compareBundles({ ...left, records: [leftRecord, leftRecord] }, right),
    ).toThrow(/duplicate record IDs/u);
  });
});

describe("bundle comparison history", () => {
  it("distinguishes advanced, diverged and missing unknown histories", () => {
    const mutationOne = evidence("mutation-one");
    const initial = createResidualUnknown(
      recordUnknownInputSchema.parse({
        question: "Which branch remains unexplained?",
        severity: "high",
        domain: "comparison",
        supporting_evidence_ids: [],
        contradicting_evidence_ids: [],
        required_authority: "shipped-artifact",
        required_confidence: "observed",
        required_environment: null,
        recommended_probes: [],
        relationships: [],
      }),
      mutationOne.evidence_id,
      null,
    );
    const mutationTwo = evidence("mutation-two");
    const update = updateUnknownInputSchema.parse({
      unknown_id: initial.unknown_id,
      expected_revision: 1,
      status: "investigating",
      severity: initial.severity,
      supporting_evidence_ids: [],
      contradicting_evidence_ids: [],
      required_authority: initial.required_authority,
      required_confidence: initial.required_confidence,
      required_environment: null,
      recommended_probes: [],
      relationships: [],
      resolution: null,
    });
    const advanced = updateResidualUnknown(
      initial,
      update,
      mutationTwo.evidence_id,
    );
    const initialBundle = createEvidenceBundle([mutationOne], [initial]);
    const advancedBundle = createEvidenceBundle(
      [mutationOne, mutationTwo],
      [initial, advanced],
    );
    expect(compareBundles(initialBundle, advancedBundle)).toMatchObject({
      status: "unknown",
      summary: { unknowns_advanced: 1, unresolved: 1 },
      changes: [
        {
          entity: "evidence",
          classification: "unknown",
        },
        {
          entity: "residual_unknown",
          classification: "history_advanced",
          extended_side: "right",
          conclusion_kind: "observed_change",
          left_digest: initial.revision_digest,
          right_digest: advanced.revision_digest,
        },
      ],
    });
    expect(
      compareBundles(initialBundle, initialBundle).summary.unknowns_unchanged,
    ).toBe(1);
    expect(
      compareBundles(advancedBundle, initialBundle).changes,
    ).toContainEqual(
      expect.objectContaining({
        classification: "history_advanced",
        extended_side: "left",
        left_digest: advanced.revision_digest,
        right_digest: initial.revision_digest,
      }),
    );
    const mutationThree = evidence("mutation-three");
    const fork = updateResidualUnknown(
      initial,
      update,
      mutationThree.evidence_id,
    );
    const forkBundle = createEvidenceBundle(
      [mutationOne, mutationThree],
      [initial, fork],
    );
    const diverged = compareBundles(advancedBundle, forkBundle);
    expect(diverged).toMatchObject({
      summary: { unknowns_diverged: 1, unknowns_advanced: 0 },
      changes: expect.arrayContaining([
        expect.objectContaining({
          classification: "history_diverged",
          conclusion_kind: "contradiction",
          left_digest: advanced.revision_digest,
          right_digest: fork.revision_digest,
        }),
      ]),
    });
    const absent = createEvidenceBundle([]);
    const missing = compareBundles(initialBundle, absent);
    expect(missing).toMatchObject({
      status: "unknown",
      summary: {
        unknowns_added: 0,
        unknowns_removed: 0,
        unresolved: 2,
      },
    });
    for (const change of [...diverged.changes, ...missing.changes])
      expect(change).not.toHaveProperty("extended_side");
    expect(missing.changes).toContainEqual(
      expect.objectContaining({
        classification: "unknown",
        conclusion_kind: "unresolved_branch",
        limitations: expect.arrayContaining([
          expect.stringMatching(
            /no inventory completeness marker.*history membership remains unknown/i,
          ),
        ]),
      }),
    );
  });
});
