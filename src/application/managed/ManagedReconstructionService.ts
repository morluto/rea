import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  executeManagedReconstructionImport,
  managedReconstructionImportRequestSchema,
  resolveManagedReconstructionImport,
} from "../../domain/managed/managedReconstruction.js";
import { ok, type Result } from "../../domain/result.js";
import { MANAGED_WORKFLOW_PROVIDER } from "../../domain/investigationProviders.js";
import { inferredWorkflowObservation } from "../InferredWorkflowObservation.js";
import {
  resolveEvidenceRequest,
  type EvidenceLookup,
} from "../EvidenceInputResolver.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { InvestigationWorkflowExecution } from "../investigation/InvestigationWorkflows.js";

const OPERATION = "import_managed_reconstruction" as const;

/**
 * Validate the raw request envelope, then authenticate and import its source;
 * the authenticated static Evidence is the import's source.
 */
export const importManagedReconstructionExecution = (
  rawInput: unknown,
  lookup?: EvidenceLookup,
  options: Pick<ExecutionOptions, "signal"> = {},
): Result<InvestigationWorkflowExecution, AnalysisError> => {
  const request = resolveEvidenceRequest(
    OPERATION,
    rawInput,
    managedReconstructionImportRequestSchema,
    lookup,
    {
      ...options,
      // A detail-summary receipt is inspect_analysis_view Evidence; its
      // parent_evidence_id is the inspect_managed_members record to lock.
      completeProducers: ["inspect_managed_members"],
    },
  );
  if (!request.ok) return request;
  const resolved = resolveManagedReconstructionImport(request.value.input);
  if (!resolved.ok) return resolved;
  const result = executeManagedReconstructionImport(resolved.value);
  const { request: authenticatedRequest, staticEvidence } = resolved.value;
  const {
    artifact_path: artifactPath,
    artifact_sha256: artifactSha256,
    evidence_id: evidenceId,
  } = result.static_observation;
  const evidence = createEvidence(
    { path: artifactPath, sha256: artifactSha256, format: "pe" },
    MANAGED_WORKFLOW_PROVIDER,
    {
      predicateType: "rea.managed-reconstruction-import",
      operation: OPERATION,
      parameters: {
        static_members_evidence_id: evidenceId,
        decompiler: result.decompiler,
        method_locks: authenticatedRequest.methods.map(
          ({ token, signature_sha256, normalized_il_sha256 }) => ({
            token,
            signature_sha256,
            normalized_il_sha256,
          }),
        ),
        notes: authenticatedRequest.notes,
      },
      ...inferredWorkflowObservation(result),
      locations: [{ kind: "artifact-path", path: artifactPath }],
    },
  );
  return ok({ evidence, sources: [staticEvidence], unknown: undefined });
};

/** Validate the raw request envelope, then authenticate and import its source. */
export const importManagedReconstructionEvidence = (
  rawInput: unknown,
  lookup?: EvidenceLookup,
  options: Pick<ExecutionOptions, "signal"> = {},
): Result<Evidence, AnalysisError> => {
  const imported = importManagedReconstructionExecution(
    rawInput,
    lookup,
    options,
  );
  return imported.ok ? ok(imported.value.evidence) : imported;
};
