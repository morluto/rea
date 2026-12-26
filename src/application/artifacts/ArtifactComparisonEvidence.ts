import {
  resolveEvidenceSource,
  type EvidenceLookup,
} from "../EvidenceInputResolver.js";
import type { z } from "zod";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  cancelledBy,
  isAborted,
} from "../../domain/analysisErrorCore.js";
import {
  shareEvidenceFileSource,
  type EvidenceFileReadOptions,
} from "../analysisView/evidenceFileSource.js";
import {
  artifactComparisonInputSchema,
  type artifactPathSourceSchema,
} from "../../contracts/artifactComparisonContracts.js";
import { parseAnalysisInput } from "../AnalysisInput.js";
import {
  compareArtifacts,
  type ArtifactComparisonResult,
} from "../../domain/artifactComparison.js";
import { ARTIFACT_COMPARISON_PROVIDER } from "../../domain/comparisonEvidenceIdentity.js";
import {
  createEvidence,
  indexEvidenceById,
  type Evidence,
} from "../../domain/evidence.js";
import { err, ok, type Result } from "../../domain/result.js";
import { unknownTarget } from "../../domain/targetIdentity.js";
import type { RecordUnknownInput } from "../../domain/residualUnknown.js";
import type { InvestigationWorkflowExecution } from "../investigation/InvestigationWorkflows.js";

import {
  collectArtifactInventorySourceEvidence,
  resolveArtifactInventoryEvidence,
} from "./ArtifactInventorySources.js";

const OPERATION = "compare_artifacts";

export interface ArtifactComparisonSources {
  readonly left: Evidence;
  readonly right: Evidence;
  readonly sourceEvidence?: readonly Evidence[];
}

export interface ArtifactComparisonOutcome {
  readonly comparison: ArtifactComparisonResult;
  readonly evidence: Evidence;
}

export type ArtifactPathSource = z.output<typeof artifactPathSourceSchema>;

export interface ArtifactComparisonSourceOptions extends EvidenceFileReadOptions {
  readonly inventoryPath?: (
    source: ArtifactPathSource,
    signal: AbortSignal | undefined,
  ) => Promise<Result<Evidence, AnalysisError>>;
}

export const resolveArtifactComparisonSources = async (
  input: unknown,
  evidenceById: EvidenceLookup | undefined,
  options: ArtifactComparisonSourceOptions = {},
): Promise<Result<ArtifactComparisonSources, AnalysisError>> => {
  const { signal } = options;
  const request = parseAnalysisInput(
    OPERATION,
    input,
    artifactComparisonInputSchema,
    signal,
  );
  if (!request.ok) return request;
  const { left: leftSource, right: rightSource } = request.value;
  const readFileSource =
    "kind" in leftSource &&
    leftSource.kind === "evidence-file" &&
    "kind" in rightSource &&
    rightSource.kind === "evidence-file" &&
    leftSource.path === rightSource.path
      ? shareEvidenceFileSource(leftSource.path)
      : undefined;
  const resolveSide = async (
    side: "left" | "right",
  ): Promise<
    Result<
      { readonly evidence: Evidence; readonly sources: readonly Evidence[] },
      AnalysisError
    >
  > => {
    const source = request.value[side];
    if ("kind" in source && source.kind === "path") {
      if (options.inventoryPath === undefined)
        return err(
          new AnalysisInputError(OPERATION, undefined, [
            {
              path: [side, "kind"],
              reason: "invalid_value",
              message:
                "This adapter cannot inventory a path source; supply inventory Evidence instead.",
            },
          ]),
        );
      const inventoried = await options.inventoryPath(source, signal);
      return inventoried.ok
        ? ok({
            evidence: inventoried.value,
            sources: collectArtifactInventorySourceEvidence(
              [inventoried.value],
              evidenceById,
            ),
          })
        : inventoried;
    }
    let linkedSources: readonly Evidence[] = [];
    const resolved = await resolveEvidenceSource(source, side, evidenceById, {
      ...options,
      ...(readFileSource === undefined ? {} : { readFileSource }),
      operation: OPERATION,
      resolveEvidence: async (candidate, related) => {
        const owner = await resolveArtifactInventoryEvidence(
          candidate,
          related,
          {
            operation: OPERATION,
            path: [side],
          },
        );
        if (!owner.ok) return owner;
        linkedSources = collectArtifactInventorySourceEvidence(
          [owner.value],
          related,
        );
        return owner;
      },
    });
    return resolved.ok
      ? ok({ evidence: resolved.value, sources: linkedSources })
      : resolved;
  };
  const left = await resolveSide("left");
  if (!left.ok) return left;
  if (isAborted(signal))
    return err(
      cancelledBy(OPERATION, signal).retainArgumentObservation(
        "left",
        left.value.evidence,
      ),
    );
  const right = await resolveSide("right");
  if (!right.ok)
    return err(
      right.error.retainArgumentObservation("left", left.value.evidence),
    );
  if (isAborted(signal))
    return err(
      cancelledBy(OPERATION, signal)
        .retainArgumentObservation("left", left.value.evidence)
        .retainArgumentObservation("right", right.value.evidence),
    );
  return ok({
    left: left.value.evidence,
    right: right.value.evidence,
    sourceEvidence: [
      ...indexEvidenceById([
        ...left.value.sources,
        ...right.value.sources,
      ]).values(),
    ],
  });
};

export const artifactComparisonSourceEvidence = (
  sources: ArtifactComparisonSources,
): readonly Evidence[] =>
  collectArtifactInventorySourceEvidence(
    sources.sourceEvidence !== undefined
      ? [...sources.sourceEvidence, sources.left, sources.right]
      : [sources.left, sources.right],
    undefined,
  );

export const compareArtifactEvidence = ({
  left,
  right,
}: ArtifactComparisonSources): Result<
  ArtifactComparisonOutcome,
  AnalysisError
> => {
  let comparison: ArtifactComparisonResult;
  try {
    comparison = compareArtifacts(left, right);
  } catch (cause: unknown) {
    if (cause instanceof AnalysisError) return err(cause);
    throw cause;
  }
  const leftEvidenceIds = [left.evidence_id];
  const rightEvidenceIds = [right.evidence_id];
  return ok({
    comparison,
    evidence: createEvidence(
      unknownTarget("derived-from-linked-evidence"),
      ARTIFACT_COMPARISON_PROVIDER,
      {
        predicateType: "rea.artifact-comparison",
        operation: OPERATION,
        parameters: {
          left_evidence_ids: leftEvidenceIds,
          right_evidence_ids: rightEvidenceIds,
        },
        result: comparison,
        confidence: "derived",
        authority: "analyst-inference",
        limitations: comparison.limitations,
        evidenceLinks: [...leftEvidenceIds, ...rightEvidenceIds],
      },
    ),
  });
};

export const artifactComparisonExecution = (
  sources: ArtifactComparisonSources,
): Result<InvestigationWorkflowExecution, AnalysisError> => {
  const compared = compareArtifactEvidence(sources);
  if (!compared.ok) return compared;
  const { left, right } = sources;
  const { comparison, evidence } = compared.value;
  return ok({
    evidence,
    sources: artifactComparisonSourceEvidence(sources),
    unknown: artifactUnknownInput(
      left,
      right,
      comparison,
      evidence.evidence_id,
    ),
  });
};

const artifactUnknownInput = (
  left: { readonly evidence_id: string },
  right: { readonly evidence_id: string },
  comparison: ArtifactComparisonResult,
  comparisonEvidenceId: string,
): RecordUnknownInput | undefined => {
  const { status } = comparison;
  if (status === "unchanged") return undefined;
  const sourceIds = [...new Set([left.evidence_id, right.evidence_id])];
  // optional-fact-default: legacy absence names no side; content contradictions apply.
  const contradictingIds = comparison.integrity_mismatch_evidence_ids ?? [];
  const contentContradictions =
    status === "changed" && left.evidence_id !== right.evidence_id
      ? [right.evidence_id]
      : [];
  const contradictions =
    contradictingIds.length > 0 ? contradictingIds : contentContradictions;
  return {
    question: `Artifact comparison is ${status} (comparison ${comparisonEvidenceId})`,
    severity:
      status === "unknown" || status === "truncated" ? "high" : "medium",
    domain: "artifact-comparison",
    supporting_evidence_ids: sourceIds.filter(
      (id) => !contradictions.includes(id),
    ),
    contradicting_evidence_ids: contradictions,
    required_authority: "shipped-artifact",
    required_confidence: "observed",
    required_environment: null,
    recommended_probes: [
      {
        operation: "inspect_artifact",
        rationale: "Inspect both artifacts and compare their complete graphs.",
      },
    ],
    relationships: [],
  };
};
