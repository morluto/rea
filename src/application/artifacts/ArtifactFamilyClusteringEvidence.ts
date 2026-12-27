import {
  callerAnalysisParameters,
  parseAnalysisInput,
} from "../AnalysisInput.js";
import { artifactFamilyClusteringInputSchema } from "../../contracts/artifactFamilyClusteringContracts.js";
import { clusterArtifactFamilySteps } from "../../domain/artifactFamilyClustering.js";
import {
  admitArtifactFamilyMembers,
  selectedArtifactFamilyBudgets,
} from "../../domain/artifactFamilyClusteringLimits.js";
import { ARTIFACT_COMPARISON_PROVIDER } from "../../domain/comparisonEvidenceIdentity.js";
import { unknownTarget } from "../../domain/targetIdentity.js";
import type { InvestigationWorkflowExecution } from "../investigation/InvestigationWorkflows.js";

import type { EvidenceLookup } from "../EvidenceInputResolver.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  cancelledBy,
} from "../../domain/analysisErrorCore.js";
import type { EvidenceInput } from "../../domain/evidenceReference.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import { err, ok, type Result } from "../../domain/result.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import {
  collectArtifactInventorySourceEvidenceForRequest,
  resolveArtifactInventoryEvidence,
} from "./ArtifactInventorySources.js";

const OPERATION = "cluster_artifacts";

export const resolveArtifactFamilyClusteringEvidence = async (
  input: EvidenceInput,
  lookup: EvidenceLookup | undefined,
  memberIndex: number,
): Promise<Result<Evidence, AnalysisError>> => {
  const path = ["members", memberIndex, "evidence"];
  const resolved = await resolveArtifactInventoryEvidence(input, lookup, {
    operation: OPERATION,
    path,
  });
  if (!resolved.ok) return resolved;
  const evidence = resolved.value;
  if (
    evidence.operation !== "inspect_artifact" &&
    evidence.operation !== "inventory_artifact"
  )
    return err(
      new AnalysisInputError(OPERATION, undefined, [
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
  readonly options: Parameters<typeof clusterArtifactFamilySteps>[1];
  readonly parameters: Readonly<Record<string, number>>;
}

export const resolveArtifactFamilyClusteringSources = async (
  input: unknown,
  lookup: EvidenceLookup | undefined,
  signal?: AbortSignal,
): Promise<Result<ArtifactFamilyClusteringSources, AnalysisError>> => {
  const request = parseAnalysisInput(
    OPERATION,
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
      if (signal !== undefined) {
        await dispatchQueuedInterrupts();
        if (signal.aborted) return err(cancelledBy(OPERATION, signal));
      }
      members.push({ label: member.label, evidence: resolved.value });
    }
    const sourceEvidence =
      await collectArtifactInventorySourceEvidenceForRequest(
        members.map((member) => member.evidence),
        lookup,
        OPERATION,
        signal,
      );
    if (!sourceEvidence.ok) return sourceEvidence;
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
      sourceEvidence: sourceEvidence.value,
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

export const artifactFamilyClusteringExecution = async (
  sources: ArtifactFamilyClusteringSources,
  signal?: AbortSignal,
): Promise<Result<InvestigationWorkflowExecution, AnalysisError>> => {
  if (signal?.aborted) return err(cancelledBy(OPERATION, signal));
  const steps = clusterArtifactFamilySteps(sources.members, sources.options);
  try {
    let step;
    do {
      step = steps.next();
      if (signal !== undefined) {
        await dispatchQueuedInterrupts();
        if (signal.aborted) return err(cancelledBy(OPERATION, signal));
      }
    } while (!step.done);
    const result = step.value;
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
          operation: OPERATION,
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
  } finally {
    steps.return(undefined as never);
  }
};
