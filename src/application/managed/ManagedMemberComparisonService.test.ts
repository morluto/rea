import { expect, it } from "vitest";

import { MANAGED_MEMBER_COMPARISON_EXAMPLE } from "../../contracts/managed/managedWorkflowExamples.js";
import { createEvidence } from "../../domain/evidence.js";
import { unknownTarget } from "../../domain/targetIdentity.js";
import { executeManagedMemberComparison } from "./ManagedMemberComparisonService.js";

it("reads the retained parent of a supplied managed-members summary", () => {
  const left = MANAGED_MEMBER_COMPARISON_EXAMPLE.left;
  const right = MANAGED_MEMBER_COMPARISON_EXAMPLE.right;
  const summary = createEvidence(
    unknownTarget("derived-from-linked-evidence"),
    {
      id: "fixture",
      name: "typed fixture",
      version: "1",
    },
    {
      operation: "inspect_analysis_view",
      parameters: {},
      result: {
        kind: "summary",
        parent_operation: "inspect_managed_members",
        parent_evidence_id: right.evidence_id,
      },
    },
  );
  const lookup = (id: string) =>
    id === left.evidence_id
      ? left
      : id === right.evidence_id
        ? right
        : id === summary.evidence_id
          ? summary
          : undefined;

  const compared = executeManagedMemberComparison(
    {
      left: { kind: "retained-evidence", evidence_id: left.evidence_id },
      right: summary,
    },
    lookup,
  );
  if (!compared.ok) throw compared.error;
  expect(compared.value.evidence.parameters).toEqual({
    left_evidence_id: left.evidence_id,
    right_evidence_id: right.evidence_id,
  });
  expect(compared.value.sources.map(({ evidence_id }) => evidence_id)).toEqual([
    left.evidence_id,
    right.evidence_id,
  ]);

  // Without the parent in the ledger, the summary names a missing parent.
  // left/right must stay distinct for the comparison schema.
  const orphanId = `ev_${"a".repeat(64)}`;
  const orphanSummary = createEvidence(
    unknownTarget("derived-from-linked-evidence"),
    { id: "fixture", name: "typed fixture", version: "1" },
    {
      operation: "inspect_analysis_view",
      parameters: {},
      result: {
        kind: "summary",
        parent_operation: "inspect_managed_members",
        parent_evidence_id: orphanId,
      },
    },
  );
  expect(
    executeManagedMemberComparison({ left: orphanSummary, right }, (id) =>
      id === right.evidence_id ? right : undefined,
    ),
  ).toMatchObject({
    ok: false,
    error: {
      evidenceId: orphanId,
      reason: "missing",
      diagnostics: { input_path: ["left"] },
    },
  });
});

it("refuses a summary of the wrong parent operation without schema remediation", () => {
  const left = MANAGED_MEMBER_COMPARISON_EXAMPLE.left;
  const wrongParent = createEvidence(
    unknownTarget("derived-from-linked-evidence"),
    { id: "fixture", name: "typed fixture", version: "1" },
    {
      operation: "inspect_analysis_view",
      parameters: {},
      result: {
        kind: "summary",
        parent_operation: "inspect_managed_artifact",
        parent_evidence_id: left.evidence_id,
      },
    },
  );
  const lookup = (id: string) =>
    id === left.evidence_id
      ? left
      : id === wrongParent.evidence_id
        ? wrongParent
        : undefined;
  const refused = executeManagedMemberComparison(
    {
      left: { kind: "retained-evidence", evidence_id: left.evidence_id },
      right: {
        kind: "retained-evidence",
        evidence_id: wrongParent.evidence_id,
      },
    },
    lookup,
  );
  expect(refused).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      issues: [
        expect.objectContaining({
          path: ["right"],
          message: expect.stringMatching(/inspect_managed_members/iu),
        }),
      ],
    },
  });
  expect(refused.ok ? "" : refused.error.message).not.toMatch(
    /declared input schema/iu,
  );
});
