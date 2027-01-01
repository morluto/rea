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
} from "../../domain/evidence.js";
import {
  managedApplicationGraphReferenceInputSchema,
  projectManagedGraph,
  readManagedGraphProjection,
} from "../../domain/managed/managedApplicationGraph.js";
import { ok, type Result } from "../../domain/result.js";
import { MANAGED_WORKFLOW_PROVIDER } from "../../domain/investigationProviders.js";
import { inferredWorkflowObservation } from "../InferredWorkflowObservation.js";

const OPERATION = "project_managed_application_graph" as const;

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
  const result = projectManagedGraph(projection.value);
  const { artifact, members, boundaries } = projection.value.sources;
  const sources = [artifact, members, boundaries].flatMap((source) =>
    source === undefined || source === null ? [] : [source.evidence],
  );
  const target = sources
    .map(({ subject }) => evidenceSubjectTarget(subject))
    .find((candidate) => candidate !== undefined);
  return ok({
    evidence: createEvidence(
      target?.format === "pe"
        ? target
        : unknownTarget("derived-from-linked-evidence"),
      MANAGED_WORKFLOW_PROVIDER,
      {
        predicateType: "rea.managed-application-graph",
        operation: OPERATION,
        parameters: { ...result.source_evidence },
        ...inferredWorkflowObservation(result),
      },
      { immutable: true },
    ),
    sources,
    unknown: undefined,
  });
};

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
