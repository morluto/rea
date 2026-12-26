import {
  AnalysisResourceConstraintError,
  fileSizeObservation,
} from "../domain/analysisErrorCore.js";
import type { AnalysisParameterLimit } from "../domain/analysisSettings.js";
import { fixedProducerInputAllowance } from "../domain/fixedAllowanceRemediation.js";
import { ArtifactReaderFailure } from "./ArtifactReader.js";
import type { StableArtifactHandle } from "./readStableArtifact.js";
import type { ArtifactReadBudget } from "../domain/artifactReadBudget.js";

interface ReadBudgetExhaustion {
  readonly budget: ArtifactReadBudget;
  readonly requiredBytes: number;
}

const exhaustions = new WeakMap<ArtifactReaderFailure, ReadBudgetExhaustion>();

const exhausted = (
  budget: ArtifactReadBudget,
  requiredBytes: number,
  what: string,
): ArtifactReaderFailure => {
  const failure = new ArtifactReaderFailure(
    "limit",
    `${what} needs ${String(requiredBytes)} bytes of reads, above the ${String(budget.maximumBytes)}-byte ${budget.parameter} read allowance.`,
    { boundary: "capacity" },
  );
  exhaustions.set(failure, { budget, requiredBytes });
  return failure;
};

export const budgetArtifactReads = (
  handle: StableArtifactHandle,
  budget: ArtifactReadBudget,
): StableArtifactHandle => {
  let read = handle.prefix.length;
  if (read > budget.maximumBytes)
    throw exhausted(budget, read, "The header prefix");
  return {
    ...handle,
    admit: (length) => {
      const requiredBytes = read + length;
      if (requiredBytes > budget.maximumBytes)
        throw exhausted(
          budget,
          requiredBytes,
          `Buffering ${String(length)} bytes of reads`,
        );
      handle.admit?.(length);
    },
    readRange: (offset, length) => {
      const requiredBytes = read + length;
      if (requiredBytes > budget.maximumBytes)
        return Promise.reject(
          exhausted(
            budget,
            requiredBytes,
            `Reading ${String(length)} bytes at file offset ${String(offset)}`,
          ),
        );
      read = requiredBytes;
      return handle.readRange(offset, length);
    },
  };
};

export const artifactReadBudgetConstraint = (
  operation: string,
  cause: unknown,
  reportedLimits: Readonly<Record<string, number>>,
): AnalysisResourceConstraintError | undefined => {
  if (!(cause instanceof ArtifactReaderFailure)) return undefined;
  const exhaustion = exhaustions.get(cause);
  if (exhaustion === undefined) return undefined;
  const { budget, requiredBytes } = exhaustion;
  const limit: AnalysisParameterLimit = {
    control_kind: "parameter",
    parameter: budget.parameter,
    effective_value: budget.maximumBytes,
    unit: "bytes",
    minimum: budget.minimumBytes,
    maximum: budget.ceilingBytes,
    default_value: budget.defaultBytes,
    applies_at: "next_call",
  };
  return new AnalysisResourceConstraintError(
    operation,
    "capacity",
    cause.message,
    { ...reportedLimits, required_read_bytes: requiredBytes },
    {
      cause,
      limit,
      retryable: false,
    },
  );
};

export const artifactFileCeilingConstraint = (
  operation: string,
  cause: ArtifactReaderFailure,
  ceiling: { readonly name: string; readonly bytes: number },
  reportedLimits: Readonly<Record<string, number>>,
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    operation,
    "file-size",
    cause.message,
    { ...reportedLimits, ...fileSizeObservation(cause.observedBytes) },
    { cause, ...fixedProducerInputAllowance(ceiling.bytes, ceiling.name) },
  );
