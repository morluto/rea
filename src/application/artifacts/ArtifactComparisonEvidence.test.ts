import { recreateArtifactSummary } from "../../../tests/fixtures/artifactEvidence.js";
import { fileSubjectTarget } from "../../../tests/fixtures/evidenceSubject.js";
import { RECREATE_EVIDENCE_GUIDANCE } from "../../domain/evidenceFormat.js";
import { expect, it } from "vitest";

import { inspectAnalysisView } from "../analysisView/AnalysisViewService.js";
import { ARTIFACT_COMPARISON_EXAMPLE } from "../../contracts/artifactComparisonExample.js";
import { sealAnalysisView } from "../../domain/analysisView/analysisView.js";
import { artifactInventorySummaryViewResultSchema } from "../../domain/analysisView/summarySchemas/artifactInventorySummarySchema.js";
import {
  createEvidence,
  parseEvidence,
  evidenceSubjectTarget,
  rebindEvidenceToTargetPath,
  type Evidence,
  type EvidenceSubjectTarget,
} from "../../domain/evidence.js";
import { EvidenceIntegrityError } from "../../domain/evidenceErrors.js";
import { resolveArtifactInventoryEvidence } from "./ArtifactInventorySources.js";
import { resolveArtifactComparisonSources } from "./ArtifactComparisonEvidence.js";
import { artifactInventoryResultSchema } from "../../domain/artifactGraph.js";
import {
  artifactGraphDigest,
  artifactManifestId,
} from "../../domain/artifactIdentity.js";

const resolveForComparison = (
  evidence: Parameters<typeof resolveArtifactInventoryEvidence>[0],
  lookup: Parameters<typeof resolveArtifactInventoryEvidence>[1],
) =>
  resolveArtifactInventoryEvidence(evidence, lookup, {
    operation: "compare_artifacts",
    path: [],
  });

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

const recreateSummary = (
  summary: Evidence,
  normalizedResult: Evidence["normalized_result"],
  parameters: Evidence["parameters"] = summary.parameters,
): Evidence =>
  recreateArtifactSummary(
    fileSubjectTarget(summary.subject),
    summary,
    normalizedResult,
    parameters,
  );

it("rejects a summary that declares the wrong parent operation", async () => {
  const { parent, summary } = await artifactSummary();
  const summaryResult = artifactInventorySummaryViewResultSchema.parse(
    summary.normalized_result,
  );
  const normalizedResult = {
    ...summaryResult,
    parent_operation: "inspect_artifact",
  };
  const forged = recreateSummary(summary, normalizedResult);
  const resolved = await resolveForComparison(forged, (evidenceId) =>
    evidenceId === parent.evidence_id ? parent : undefined,
  );
  expect(resolved.ok).toBe(false);
  if (!resolved.ok)
    expect(resolved.error).toBeInstanceOf(EvidenceIntegrityError);
});

it("rejects summary parameters that do not identify the projected parent", async () => {
  const { parent, summary } = await artifactSummary();
  const forged = recreateSummary(summary, summary.normalized_result, {
    ...summary.parameters,
    parent_evidence_id: `ev_${"f".repeat(64)}`,
  });
  const resolved = await resolveForComparison(forged, (evidenceId) =>
    evidenceId === parent.evidence_id ? parent : undefined,
  );
  expect(resolved.ok).toBe(false);
  if (!resolved.ok)
    expect(resolved.error).toBeInstanceOf(EvidenceIntegrityError);
});

const traversalUnknown =
  "Producer traversal coverage is unknown; missing matches do not prove source absence.";
const hashesUnknown =
  "Content hashes are unknown for some recorded files; missing node IDs do not prove content absence.";

type SummaryEra = "pre-ce1f4b1bb" | "pre-b395190e4" | "current";

const unknownInventory = (target: Partial<EvidenceSubjectTarget> = {}) => {
  const original = ARTIFACT_COMPARISON_EXAMPLE.left;
  const inventory = artifactInventoryResultSchema.parse(
    original.normalized_result,
  );
  inventory.coverage.status = "unknown";
  inventory.occurrences[0]!.hash_status = "unavailable";
  if (target.format === "esp-flash-image") {
    inventory.manifest.root_format = target.format;
    for (const occurrence of inventory.occurrences)
      if (occurrence.logical_path === ".")
        occurrence.artifact_format = target.format;
  }
  const graphSha256 = artifactGraphDigest({
    nodes: inventory.nodes,
    occurrences: inventory.occurrences,
    edges: inventory.edges,
    contradictions: inventory.integrity_contradictions,
  });
  inventory.manifest.graph_sha256 = graphSha256;
  inventory.manifest.manifest_id = artifactManifestId(
    inventory.manifest.root_artifact_id,
    graphSha256,
  );
  return createEvidence(
    {
      path: "historical-inventory",
      sha256: inventory.manifest.root_sha256,
      format: "file",
      ...target,
    },
    original.provider,
    {
      operation: "inventory_artifact",
      parameters: {},
      result: inventory,
      confidence: "observed",
      authority: "shipped-artifact",
    },
  );
};

const resealSummary = (
  result: ReturnType<typeof artifactInventorySummaryViewResultSchema.parse>,
) => {
  const { view_digest: _digest, ...unsigned } = result;
  return artifactInventorySummaryViewResultSchema.parse(
    sealAnalysisView(unsigned),
  );
};

const summaryAtEra = async (era: SummaryEra, aliasPath?: string) => {
  const parent = unknownInventory();
  const selectedParent =
    aliasPath === undefined
      ? parent
      : rebindEvidenceToTargetPath(parent, {
          ...fileSubjectTarget(parent.subject),
          path: aliasPath,
        });
  const projected = await inspectAnalysisView({
    source: { kind: "inline", evidence: selectedParent },
    view: { kind: "summary" },
  });
  if (!projected.ok) throw projected.error;
  const current = artifactInventorySummaryViewResultSchema.parse(
    projected.value.normalized_result,
  );
  expect(current.summary.source_coverage).toEqual({
    scope: "root",
    status: "unknown",
  });
  expect(current.unknowns).toContain(traversalUnknown);
  expect(current.unknowns).toContain(hashesUnknown);
  const { source_coverage: _coverage, ...withoutCoverage } = current.summary;
  const result = {
    ...current,
    summary: era === "pre-ce1f4b1bb" ? withoutCoverage : current.summary,
    unknowns: current.unknowns.filter(
      (unknown) =>
        era === "current" ||
        (unknown !== hashesUnknown &&
          (era !== "pre-ce1f4b1bb" || unknown !== traversalUnknown)),
    ),
  };
  return {
    parent,
    summary: recreateSummary(projected.value, resealSummary(result)),
  };
};

it.each<SummaryEra>(["pre-ce1f4b1bb", "pre-b395190e4"])(
  "refuses the %s summary with recreate guidance",
  async (era) => {
    const { parent, summary } = await summaryAtEra(era);
    const resolved = await resolveForComparison(summary, () => parent);
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.error).toBeInstanceOf(EvidenceIntegrityError);
    expect(resolved.error.message).toContain(RECREATE_EVIDENCE_GUIDANCE);
  },
);

it("authenticates the caller alias without modifying either Evidence commitment", async () => {
  const { parent, summary } = await summaryAtEra(
    "current",
    "/selected/alias.bin",
  );
  const result = artifactInventorySummaryViewResultSchema.parse(
    summary.normalized_result,
  );
  expect(result.artifact.path).toBe("/selected/alias.bin");
  expect(parent.subject.local_path).toBe("historical-inventory");
  const before = structuredClone({ parent, summary });
  const originalJson = JSON.stringify([
    parent.normalized_result,
    summary.normalized_result,
  ]);
  expect(await resolveForComparison(summary, () => parent)).toEqual({
    ok: true,
    value: before.parent,
  });
  expect({ parent, summary }).toEqual(before);
  expect(
    JSON.stringify([parent.normalized_result, summary.normalized_result]),
  ).toBe(originalJson);
  expect(parseEvidence(parent).evidence_id).toBe(before.parent.evidence_id);
  expect(parseEvidence(summary).evidence_id).toBe(before.summary.evidence_id);
});

it("authenticates a current summary after its retained parent is rebound to an alias path", async () => {
  const { parent, summary } = await summaryAtEra("current");
  const rebound = rebindEvidenceToTargetPath(parent, {
    ...fileSubjectTarget(parent.subject),
    path: "/selected/alias.bin",
  });
  expect(rebound.evidence_id).toBe(parent.evidence_id);
  expect(await resolveForComparison(summary, () => rebound)).toEqual({
    ok: true,
    value: rebound,
  });
});

it.each([
  "coverage-only",
  "traversal-only",
  "hash-only-without-traversal",
  "all-unknowns",
  "wrong-count",
  "wrong-parent-digest",
  "wrong-parameters",
] as const)(
  "rejects an unsupported historical summary: %s",
  async (variant) => {
    const { parent, summary } = await summaryAtEra("current");
    const result = artifactInventorySummaryViewResultSchema.parse(
      summary.normalized_result,
    );
    let parameters = summary.parameters;
    switch (variant) {
      case "coverage-only":
        delete result.summary.source_coverage;
        break;
      case "traversal-only":
        result.unknowns = result.unknowns.filter(
          (unknown) => unknown !== traversalUnknown,
        );
        break;
      case "hash-only-without-traversal":
        delete result.summary.source_coverage;
        result.unknowns = result.unknowns.filter(
          (unknown) => unknown !== traversalUnknown,
        );
        break;
      case "all-unknowns":
        result.unknowns = [];
        break;
      case "wrong-count":
        result.summary.available_counts.occurrences += 1;
        break;
      case "wrong-parent-digest":
        result.parent_digest = "f".repeat(64);
        break;
      case "wrong-parameters":
        parameters = {
          ...parameters,
          parent_evidence_id: `ev_${"f".repeat(64)}`,
        };
        break;
    }
    const forged = recreateSummary(summary, resealSummary(result), parameters);
    const resolved = await resolveForComparison(forged, () => parent);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok)
      expect(resolved.error).toBeInstanceOf(EvidenceIntegrityError);
  },
);

it("rejects a recommitted current summary whose authority differs from its projection", async () => {
  const { parent, summary } = await summaryAtEra("current");
  const forged = recreateSummary(
    { ...summary, authority: "analyst-inference" },
    summary.normalized_result,
  );
  expect(forged.evidence_id).not.toBe(summary.evidence_id);
  const resolved = await resolveForComparison(forged, () => parent);
  expect(resolved).toMatchObject({
    ok: false,
    error: { _tag: "EvidenceIntegrityError" },
  });
});

it("authenticates a retained parent's content instead of trusting its original ID", async () => {
  const { parent, summary } = await summaryAtEra("current");
  expect(await resolveForComparison(summary, () => parent)).toEqual({
    ok: true,
    value: parent,
  });
  const tampered: Evidence = {
    ...parent,
    raw_result: { changed: true },
  };
  expect(await resolveForComparison(summary, () => tampered)).toMatchObject({
    ok: false,
    error: { _tag: "EvidenceIntegrityError", issuePath: ["evidence_id"] },
  });
});

it("authenticates an alias summary of a selected flash image against its retained inventory", async () => {
  const parent = unknownInventory({
    format: "esp-flash-image",
    selection: {
      kind: "esp-flash",
      flash_offset: 0x1_0000,
      partition_table_offset: 0x8000,
    },
  });
  const { name: _name, ...target } = evidenceSubjectTarget(parent.subject)!;
  const alias = rebindEvidenceToTargetPath(parent, {
    ...target,
    path: "/selected/alias.bin",
  });
  expect(alias.subject?.local_path).toBe("/selected/alias.bin");
  const summary = await inspectAnalysisView({
    source: { kind: "inline", evidence: alias },
    view: { kind: "summary" },
  });
  if (!summary.ok) throw summary.error;
  expect(await resolveForComparison(summary.value, () => parent)).toEqual({
    ok: true,
    value: parent,
  });
});

it("preserves cancellation while the current inventory owner resolves a retained summary", async () => {
  const { parent, summary } = await artifactSummary();
  const right = ARTIFACT_COMPARISON_EXAMPLE.right;
  const records = new Map(
    [parent, summary, right].map((record) => [record.evidence_id, record]),
  );
  const controller = new AbortController();
  const reason = new Error("cancelled during inventory source resolution");
  let parentReads = 0;
  const result = await resolveArtifactComparisonSources(
    {
      left: { kind: "retained-evidence", evidence_id: summary.evidence_id },
      right: { kind: "retained-evidence", evidence_id: right.evidence_id },
    },
    (id) => {
      if (id === parent.evidence_id) {
        parentReads += 1;
        controller.abort(reason);
      }
      return records.get(id);
    },
    { signal: controller.signal },
  );
  expect(parentReads).toBeGreaterThan(0);
  expect(result).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisCancelledError",
      operation: "compare_artifacts",
      cause: reason,
    },
  });
});
