import { recreateArtifactSummary } from "../../../tests/fixtures/artifactEvidence.js";
import { fileSubjectTarget } from "../../../tests/fixtures/evidenceSubject.js";
import { expect, it } from "vitest";

import { inspectAnalysisView } from "../analysisView/AnalysisViewService.js";
import { ARTIFACT_COMPARISON_EXAMPLE } from "../../contracts/artifactComparisonExample.js";
import { artifactInventorySummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/artifactInventorySummarySchema.js";
import {
  createEvidence,
  rebindEvidenceToTargetPath,
  evidenceSubjectTarget,
  parseEvidence,
} from "../../domain/evidence.js";
import {
  EvidenceIntegrityError,
  EvidenceReferenceError,
} from "../../domain/evidenceErrors.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import { resolveArtifactFamilyClusteringEvidence } from "./ArtifactFamilyClusteringEvidence.js";

const artifactSummary = async () => {
  const parent = ARTIFACT_COMPARISON_EXAMPLE.left;
  const summary = await inspectAnalysisView(
    {
      source: { kind: "inline", evidence: parent },
      view: { kind: "summary" },
    },
    (evidenceId) => (evidenceId === parent.evidence_id ? parent : undefined),
  );
  if (!summary.ok) throw summary.error;
  return { parent, summary: summary.value };
};

it("resolves a retained Evidence ID to the retained inventory", async () => {
  const parent = ARTIFACT_COMPARISON_EXAMPLE.left;
  const resolved = await resolveArtifactFamilyClusteringEvidence(
    { kind: "retained-evidence", evidence_id: parent.evidence_id },
    (id) => (id === parent.evidence_id ? parent : undefined),
    0,
  );
  expect(resolved).toEqual({ ok: true, value: parent });
});

it("refuses a retained Evidence ID whose operation is not an artifact inventory", async () => {
  const parent = ARTIFACT_COMPARISON_EXAMPLE.left;
  const nonArtifact = createEvidence(
    evidenceSubjectTarget(parent.subject)!,
    parent.provider,
    {
      operation: "disassemble_function",
      parameters: {},
      result: { functions: [] },
      limitations: [],
    },
  );
  const resolved = await resolveArtifactFamilyClusteringEvidence(
    { kind: "retained-evidence", evidence_id: nonArtifact.evidence_id },
    (id) => (id === nonArtifact.evidence_id ? nonArtifact : undefined),
    0,
  );
  expect(resolved.ok).toBe(false);
  if (!resolved.ok) {
    expect(resolved.error).toBeInstanceOf(AnalysisInputError);
  }
});

it("resolves an artifact summary to its exact retained parent inventory", async () => {
  const { parent, summary } = await artifactSummary();
  const resolved = await resolveArtifactFamilyClusteringEvidence(
    summary,
    (evidenceId) => (evidenceId === parent.evidence_id ? parent : undefined),
    0,
  );
  expect(resolved).toEqual({ ok: true, value: parent });
});

it.each(["missing", "identity_mismatch"] as const)(
  "identifies the failing member for inventory or parent errors (%s)",
  async (reason) => {
    const { parent, summary } = await artifactSummary();
    const lookup =
      reason === "missing"
        ? undefined
        : () => ARTIFACT_COMPARISON_EXAMPLE.right;
    for (const input of [
      { kind: "retained-evidence" as const, evidence_id: parent.evidence_id },
      summary,
    ]) {
      const resolved = await resolveArtifactFamilyClusteringEvidence(
        input,
        lookup,
        3,
      );
      if (resolved.ok) throw new Error("Expected an unresolved inventory");
      expect(resolved.error).toBeInstanceOf(EvidenceReferenceError);
      expect(resolved.error).toMatchObject({
        reason,
        diagnostics: { input_path: ["members", 3, "evidence"] },
      });
    }
  },
);

it("rejects summary facts that do not reproject from the complete parent", async () => {
  const { parent, summary } = await artifactSummary();
  const summaryResult = artifactInventorySummaryViewResultSchema.parse(
    summary.normalized_result,
  );
  const normalizedResult = {
    ...summaryResult,
    summary: {
      ...summaryResult.summary,
      available_counts: {
        ...summaryResult.summary.available_counts,
        nodes: summaryResult.summary.available_counts.nodes + 1,
      },
    },
  };
  if (summary.subject === null)
    throw new Error("artifact summary fixture must identify its subject");
  const forged = recreateArtifactSummary(
    evidenceSubjectTarget(summary.subject)!,
    summary,
    normalizedResult,
  );
  const resolved = await resolveArtifactFamilyClusteringEvidence(
    forged,
    (evidenceId) => (evidenceId === parent.evidence_id ? parent : undefined),
    0,
  );
  expect(resolved.ok).toBe(false);
  if (!resolved.ok)
    expect(resolved.error).toBeInstanceOf(EvidenceIntegrityError);
});

it("accepts display-only subject changes excluded from Evidence identity", async () => {
  const { parent, summary } = await artifactSummary();
  if (summary.subject === null)
    throw new Error("artifact summary fixture must identify its subject");
  const displayOnly = parseEvidence({
    ...summary,
    subject: {
      ...summary.subject,
      name: "renamed.app",
      local_path: "/display-only/renamed.app",
    },
  });
  const resolved = await resolveArtifactFamilyClusteringEvidence(
    displayOnly,
    (evidenceId) => (evidenceId === parent.evidence_id ? parent : undefined),
    0,
  );
  expect(resolved).toEqual({ ok: true, value: parent });
});

it("resolves a caller alias summary against its exact retained parent", async () => {
  const parent = ARTIFACT_COMPARISON_EXAMPLE.left;
  const alias = rebindEvidenceToTargetPath(parent, {
    ...fileSubjectTarget(parent.subject),
    path: "/selected/alias.bin",
  });
  const projected = await inspectAnalysisView(
    {
      source: { kind: "inline", evidence: alias },
      view: { kind: "summary" },
    },
    () => parent,
  );
  if (!projected.ok) throw projected.error;
  const resolved = await resolveArtifactFamilyClusteringEvidence(
    projected.value,
    (id) => (id === parent.evidence_id ? parent : undefined),
    0,
  );
  expect(resolved).toEqual({ ok: true, value: parent });
});
