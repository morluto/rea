import {
  functionComparisonInputSchema,
  type FunctionComparisonResult,
} from "../../domain/functionComparisonSchemas.js";
import { compareFunctionSnapshotsWithEvidenceSteps } from "../../domain/functionComparison.js";
import { parseFunctionEvidence } from "../../domain/functionDossierEvidence.js";
import { uniqueSorted } from "../../domain/canonicalOrdering.js";
import type { RecordUnknownInput } from "../../domain/residualUnknown.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { cancelledBy } from "../../domain/analysisErrorCore.js";
import { dispatchQueuedInterrupts } from "../../process/queuedInterrupts.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  resolveEvidenceRequest,
  type EvidenceLookup,
} from "../EvidenceInputResolver.js";
import type { EvidenceWorkflowExecution } from "./EvidenceWorkflowExecution.js";

export interface FunctionComparisonExecution extends EvidenceWorkflowExecution {
  readonly unknown: RecordUnknownInput | undefined;
}

function* compareFunctionEvidenceSteps(
  input: unknown,
  lookup?: EvidenceLookup,
  signal?: AbortSignal,
): Generator<void, Result<FunctionComparisonExecution, AnalysisError>> {
  const selected = resolveEvidenceRequest(
    "compare_functions",
    input,
    functionComparisonInputSchema,
    lookup,
    signal === undefined ? {} : { signal },
  );
  if (!selected.ok) return selected;
  const left = parseFunctionEvidence(selected.value.input.left, {
    operation: "compare_functions",
    path: ["left"],
  });
  if (!left.ok) return left;
  const right = parseFunctionEvidence(selected.value.input.right, {
    operation: "compare_functions",
    path: ["right"],
  });
  if (!right.ok) return right;
  try {
    const {
      include_normalized_views,
      max_named_symbol_code_units,
      max_normalized_diff_edits,
      normalized_diff_timeout_ms,
    } = selected.value.input;
    const { comparison, evidence } =
      yield* compareFunctionSnapshotsWithEvidenceSteps(
        left.value,
        right.value,
        {
          includeNormalizedViews: include_normalized_views,
          ...(max_named_symbol_code_units === undefined
            ? {}
            : { maxNamedSymbolCodeUnits: max_named_symbol_code_units }),
          ...(max_normalized_diff_edits === undefined
            ? {}
            : { maxNormalizedDiffEdits: max_normalized_diff_edits }),
          ...(normalized_diff_timeout_ms === undefined
            ? {}
            : { normalizedDiffTimeoutMs: normalized_diff_timeout_ms }),
        },
      );
    const leftEvidence = left.value.evidence;
    const rightEvidence = right.value.evidence;
    return ok({
      evidence,
      sources: [leftEvidence, rightEvidence],
      unknown: comparisonUnknownInput(
        comparison,
        leftEvidence.evidence_id,
        rightEvidence.evidence_id,
        evidence.evidence_id,
      ),
    });
  } catch (cause: unknown) {
    if (cause instanceof AnalysisError) return err(cause);
    throw cause;
  }
}

export const compareFunctionEvidence = (
  input: unknown,
  lookup?: EvidenceLookup,
  signal?: AbortSignal,
): Result<FunctionComparisonExecution, AnalysisError> => {
  const steps = compareFunctionEvidenceSteps(input, lookup, signal);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

export const compareFunctionEvidenceForRequest = async (
  input: unknown,
  lookup: EvidenceLookup,
  signal: AbortSignal,
): Promise<Result<FunctionComparisonExecution, AnalysisError>> => {
  const steps = compareFunctionEvidenceSteps(input, lookup, signal);
  try {
    while (!signal.aborted) {
      const step = steps.next();
      if (step.done) return step.value;
      await dispatchQueuedInterrupts();
    }
    return err(cancelledBy("compare_functions", signal));
  } finally {
    steps.return(undefined as never);
  }
};

const comparisonUnknownInput = (
  comparison: FunctionComparisonResult,
  leftId: string,
  rightId: string,
  comparisonEvidenceId: string,
): RecordUnknownInput | undefined => {
  const discoveryUnresolved = comparison.dimensions.some(
    ({ dimension, discovery_status }) =>
      dimension === "calls" && discovery_status !== "complete",
  );
  const status =
    comparison.status === "unchanged" && discoveryUnresolved
      ? "unknown"
      : comparison.status;
  if (status === "unchanged") return undefined;
  const dimensions = comparison.dimensions
    .filter(
      ({ dimension, status: dimensionStatus }) =>
        dimensionStatus === status ||
        (dimension === "calls" && discoveryUnresolved),
    )
    .map(({ dimension }) => dimension);
  const contradictory = status === "changed";
  return {
    question: `Function comparison is ${status}${discoveryUnresolved ? "; call discovery is not fully established" : ""} (comparison ${comparisonEvidenceId})`,
    severity: status === "changed" ? "medium" : "high",
    domain: "function-comparison",
    comparison_conclusion_scope: {
      comparison_evidence_id: comparisonEvidenceId,
      dimensions: uniqueSorted([
        ...(status === "unknown" || dimensions.length === 0
          ? ["overall" as const]
          : []),
        ...dimensions,
      ]),
    },
    supporting_evidence_ids: contradictory
      ? [leftId, comparisonEvidenceId]
      : [...new Set([leftId, rightId, comparisonEvidenceId])],
    contradicting_evidence_ids:
      contradictory && rightId !== leftId ? [rightId] : [],
    required_authority: "shipped-artifact",
    required_confidence: "observed",
    required_environment: null,
    recommended_probes: [
      {
        operation: "analyze_function",
        rationale:
          "Capture complete dossiers for both functions under the same target context.",
      },
    ],
    relationships: [],
  };
};
