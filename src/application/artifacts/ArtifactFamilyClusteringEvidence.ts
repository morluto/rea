import {
  callerAnalysisParameters,
  parseAnalysisInput,
} from "../AnalysisInput.js";
import { artifactFamilyClusteringInputSchema } from "../../contracts/artifactFamilyClusteringContracts.js";
import { clusterArtifactFamilies } from "../../domain/artifactFamilyClustering.js";
import {
  admitArtifactFamilyMembers,
  selectedArtifactFamilyBudgets,
} from "../../domain/artifactFamilyClusteringLimits.js";
import { ARTIFACT_COMPARISON_PROVIDER } from "../../domain/comparisonEvidenceIdentity.js";
import { unknownTarget } from "../../domain/targetIdentity.js";
import type { InvestigationWorkflowExecution } from "../investigation/InvestigationWorkflows.js";

import type { EvidenceLookup } from "../EvidenceInputResolver.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import type { EvidenceInput } from "../../domain/evidenceReference.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  collectArtifactInventorySourceEvidence,
  resolveArtifactInventoryEvidence,
} from "./ArtifactInventorySources.js";

/** Resolve and authenticate the inventory selected by one labelled member. */
export const resolveArtifactFamilyClusteringEvidence = async (
  input: EvidenceInput,
  lookup: EvidenceLookup | undefined,
  memberIndex: number,
): Promise<Result<Evidence, AnalysisError>> => {
  const path = ["members", memberIndex, "evidence"];
  const resolved = await resolveArtifactInventoryEvidence(input, lookup, {
    operation: "cluster_artifacts",
    path,
  });
  if (!resolved.ok) return resolved;
  const evidence = resolved.value;
  if (
    evidence.operation !== "inspect_artifact" &&
    evidence.operation !== "inventory_artifact"
  )
    return err(
      new AnalysisInputError("cluster_artifacts", undefined, [
        {
          path,
          reason: "invalid_value",
          message:
            "Clustering requires artifact inventory Evidence or its summary.",
        },
      ]).retainDiagnostics({ input_path: path }),
    );
  return resolved;
};

export interface ArtifactFamilyClusteringSources {
  readonly members: readonly {
    readonly label: string;
    readonly evidence: Evidence;
  }[];
  readonly sourceEvidence: readonly Evidence[];
  readonly options: Parameters<typeof clusterArtifactFamilies>[1];
  readonly parameters: Readonly<Record<string, number>>;
}

/** Admit the roster once, then resolve every member through the shared source owner. */
export const resolveArtifactFamilyClusteringSources = async (
  input: unknown,
  lookup: EvidenceLookup | undefined,
  signal?: AbortSignal,
): Promise<Result<ArtifactFamilyClusteringSources, AnalysisError>> => {
  const request = parseAnalysisInput(
    "cluster_artifacts",
    input,
    artifactFamilyClusteringInputSchema,
    signal,
  );
  if (!request.ok) return request;
  const budgets = selectedArtifactFamilyBudgets(request.value);
  try {
    admitArtifactFamilyMembers(request.value.members.length, budgets);
    const members: { readonly label: string; readonly evidence: Evidence }[] =
      [];
    for (const [index, member] of request.value.members.entries()) {
      const resolved = await resolveArtifactFamilyClusteringEvidence(
        member.evidence,
        lookup,
        index,
      );
      if (!resolved.ok) return resolved;
      members.push({ label: member.label, evidence: resolved.value });
    }
    const selected = callerAnalysisParameters(input)(request.value);
    const parameters: Record<string, number> = {};
    for (const key of [
      "shared_member_minimum",
      "offset",
      "limit",
      "max_members",
      "max_index_nodes",
      "max_working_bytes",
    ] as const) {
      const value = selected[key];
      if (value !== undefined) parameters[key] = value;
    }
    return ok({
      members,
      sourceEvidence: collectArtifactInventorySourceEvidence(
        members.map((member) => member.evidence),
        lookup,
      ),
      options: {
        budgets,
        offset: request.value.offset,
        limit: request.value.limit,
        ...(request.value.shared_member_minimum === undefined
          ? {}
          : { sharedMemberMinimum: request.value.shared_member_minimum }),
      },
      parameters,
    });
  } catch (cause) {
    if (cause instanceof AnalysisError) return err(cause);
    throw cause;
  }
};

/** Retain the complete selected result and source closure before delivery projection. */
export const artifactFamilyClusteringExecution = (
  sources: ArtifactFamilyClusteringSources,
): Result<InvestigationWorkflowExecution, AnalysisError> => {
  try {
    const result = clusterArtifactFamilies(sources.members, sources.options);
    const roster = sources.members.map(({ label, evidence }) => ({
      label,
      evidence_id: evidence.evidence_id,
    }));
    return ok({
      evidence: createEvidence(
        unknownTarget("derived-from-linked-evidence"),
        ARTIFACT_COMPARISON_PROVIDER,
        {
          predicateType: "rea.artifact-family-clustering",
          operation: "cluster_artifacts",
          parameters: { ...sources.parameters, members: roster },
          result,
          confidence: "derived",
          authority: "analyst-inference",
          limitations: result.limitations,
          evidenceLinks: roster.map((member) => member.evidence_id),
        },
      ),
      sources: sources.sourceEvidence,
      unknown: undefined,
    });
  } catch (cause) {
    if (cause instanceof AnalysisError) return err(cause);
    throw cause;
  }
};
