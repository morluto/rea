import { unknownTarget } from "../../domain/targetIdentity.js";
import {
  resolveEvidenceRequest,
  type EvidenceLookup,
} from "../EvidenceInputResolver.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { InvestigationWorkflowExecution } from "../investigation/InvestigationWorkflows.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  createEvidence,
  evidenceSubjectTarget,
  type Evidence,
  type EvidenceSubjectTarget,
} from "../../domain/evidence.js";
import {
  managedApplicationGraphReferenceInputSchema,
  projectManagedGraph,
  readManagedGraphProjection,
  type ManagedApplicationGraphResult,
  type ParsedManagedGraphInput,
} from "../../domain/managed/managedApplicationGraph.js";
import { ok, type Result } from "../../domain/result.js";
import { MANAGED_WORKFLOW_PROVIDER } from "../../domain/investigationProviders.js";
import { inferredWorkflowObservation } from "../InferredWorkflowObservation.js";

const OPERATION = "project_managed_application_graph" as const;

/**
 * Project authenticated managed Evidence into a provider-neutral graph; the
 * selected artifact, member and boundary records are its sources.
 */
export const projectManagedApplicationGraphExecution = (
  rawInput: unknown,
  lookup?: EvidenceLookup,
  options: Pick<ExecutionOptions, "signal"> = {},
): Result<InvestigationWorkflowExecution, AnalysisError> => {
  const request = resolveEvidenceRequest(
    OPERATION,
    rawInput,
    managedApplicationGraphReferenceInputSchema,
    lookup,
    {
      ...options,
      // Summary receipts are inspect_analysis_view Evidence; resolve each to
      // the parent producer this projection authenticates.
      completeProducers: [
        "inspect_managed_artifact",
        "inspect_managed_members",
        "inspect_managed_native_boundaries",
      ],
    },
  );
  if (!request.ok) return request;
  const projection = readManagedGraphProjection(request.value.input);
  if (!projection.ok) return projection;
  const { artifact, members, boundaries } = projection.value.sources;
  return ok({
    evidence: createManagedApplicationGraphEvidence(
      projection.value.sources,
      projectManagedGraph(projection.value),
    ),
    sources: [artifact, members, boundaries].flatMap((source) =>
      source === undefined || source === null ? [] : [source.evidence],
    ),
    unknown: undefined,
  });
};

/** Project authenticated managed Evidence into a provider-neutral graph. */
export const projectManagedApplicationGraphEvidence = (
  rawInput: unknown,
  lookup?: EvidenceLookup,
  options: Pick<ExecutionOptions, "signal"> = {},
): Result<Evidence, AnalysisError> => {
  const projected = projectManagedApplicationGraphExecution(
    rawInput,
    lookup,
    options,
  );
  return projected.ok ? ok(projected.value.evidence) : projected;
};

const createManagedApplicationGraphEvidence = (
  input: ParsedManagedGraphInput,
  result: ManagedApplicationGraphResult,
): Evidence =>
  createEvidence(
    subjectTarget(input) ?? unknownTarget("derived-from-linked-evidence"),
    MANAGED_WORKFLOW_PROVIDER,
    {
      predicateType: "rea.managed-application-graph",
      operation: OPERATION,
      parameters: {
        managed_artifact_evidence_id:
          input.artifact?.evidence.evidence_id ?? null,
        managed_members_evidence_id:
          input.members?.evidence.evidence_id ?? null,
        managed_native_boundaries_evidence_id:
          input.boundaries?.evidence.evidence_id ?? null,
      },
      ...inferredWorkflowObservation(result),
    },
    { immutable: true },
  );

const subjectTarget = (
  input: ParsedManagedGraphInput,
): EvidenceSubjectTarget | undefined => {
  // Every subject is present; an unknown one names no file, so the first
  // file subject among the inputs is the graph's target.
  const target = [input.artifact, input.members, input.boundaries]
    .map((source) => evidenceSubjectTarget(source?.evidence.subject))
    .find((candidate) => candidate !== undefined);
  return target?.format === "pe" ? target : undefined;
};
