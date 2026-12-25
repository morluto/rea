import {
  cancelledBy,
  AnalysisOutputError,
  AnalysisCancelledError,
  AnalysisTimeoutError,
} from "../domain/analysisErrorCore.js";
import {
  primaryAnalysisError,
  type AnalysisError,
} from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { isAbortOf } from "../process/SignalAbort.js";
import {
  ArtifactReaderFailure,
  artifactFileCancellationError,
} from "../resources/index.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import {
  VINEFLOWER_DIAGNOSTIC_BYTES,
  VINEFLOWER_MAX_DIAGNOSTIC_BYTES,
  type JvmOperation,
} from "../domain/jvm/jvmAnalysis.js";
import { producerLimitControl } from "../domain/producerResourceLimits.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import type { ProviderFailureDialect } from "../providers/classifyProviderFailure.js";
import { processInspectionCancellationError } from "../providers/OwnedCommandCleanup.js";
import { VINEFLOWER_PROVIDER_IDENTITY } from "./VineflowerProviderIdentity.js";

export const VERSION_PROBE_MS = 20_000;
export const TIMEOUT_MS = 600_000;

export interface VineflowerCommandLimits {
  readonly timeoutMs: number;
  readonly diagnosticBytes: number;
}

export const VERSION_PROBE_LIMITS: VineflowerCommandLimits = {
  timeoutMs: VERSION_PROBE_MS,
  diagnosticBytes: 4 * 1024 * 1024,
};

const diagnosticRecovery = ({
  timeoutMs,
  diagnosticBytes,
}: VineflowerCommandLimits) =>
  timeoutMs === VERSION_PROBE_MS
    ? fixedAllowanceOptions(
        "The Vineflower version-output capture allowance",
        "capture",
        {
          limit: diagnosticBytes,
          unit: "bytes",
          narrowing:
            "Check that the selected launcher starts Vineflower and prints only its help text.",
        },
      )
    : {
        retryable: false,
        limit: producerLimitControl(
          "diagnostic_bytes",
          diagnosticBytes,
          VINEFLOWER_DIAGNOSTIC_BYTES,
          VINEFLOWER_MAX_DIAGNOSTIC_BYTES,
        ),
      };

export const vineflowerFailureDialect = (
  operation: JvmOperation,
  limits: VineflowerCommandLimits,
  signal?: AbortSignal,
): ProviderFailureDialect => ({
  providerId: VINEFLOWER_PROVIDER_IDENTITY.id,
  operation,
  command: () => ({
    operation,
    capturedOutput: capturedProviderOutput,
    timeout: {
      ms: limits.timeoutMs,
      remediationAction: `The Vineflower ${limits.timeoutMs === VERSION_PROBE_MS ? "version probe" : "decompilation command"} reached its fixed ${String(limits.timeoutMs)} ms deadline (no runtime override). Check the selected launcher and Java installation. For decompilation, select a smaller complete artifact if it answers the same question.`,
    },
    outputLimit: {
      reason: "Vineflower diagnostics exceeded the retained output budget",
      limits: { diagnostic_bytes: limits.diagnosticBytes },
      recovery: diagnosticRecovery(limits),
    },
    dialect: (outcome, details) =>
      new AnalysisOutputError(
        operation,
        `Vineflower execution failed: ${outcome.message}`,
        details,
      ),
  }),
  commandCleanup: (_failure, primary, outcome) =>
    outcome.output === undefined
      ? primary
      : primary.retainCapturedOutput(
          capturedProviderOutput(outcome.output.snapshot),
        ),
  recognise: (cause, { cause: _original, ...details }) =>
    cause instanceof ArtifactReaderFailure && cause.reason === "cancelled"
      ? artifactFileCancellationError(operation, cause, details)
      : processInspectionCancellationError(cause, operation),
  unclassified: (cause, { cause: _original, ...details }) =>
    isAbortOf(cause, signal)
      ? cancelledBy(operation, signal, details)
      : new ProviderAdapterError(VINEFLOWER_PROVIDER_IDENTITY.id, operation, {
          ...details,
          cause,
          userMessage: errorMessage(cause),
          diagnostics: { reason: errorMessage(cause) },
        }),
});

export const withVineflowerDeadline = (
  failure: AnalysisError,
  operation: JvmOperation,
  timeoutMs: number,
  deadline: AbortSignal,
): AnalysisError => {
  const primary = primaryAnalysisError(failure);
  if (!(
    primary instanceof AnalysisCancelledError &&
    isAbortOf(primary.cause, deadline)
  )) {
    if (!(
      primary instanceof AnalysisTimeoutError && primary.timeoutMs === timeoutMs
    ))
      primary.retainSecondaryFailure(
        new AnalysisTimeoutError(operation, timeoutMs, {
          cause: deadline.reason,
        }),
      );
    return failure;
  }
  const timedOut = new AnalysisTimeoutError(operation, timeoutMs, {
    cause: failure,
    ...(failure.capturedOutput === undefined
      ? {}
      : { capturedOutput: failure.capturedOutput }),
    ...(failure.partialObservation === undefined
      ? {}
      : { partialObservation: failure.partialObservation }),
    ...(failure.diagnostics === undefined
      ? {}
      : { diagnostics: failure.diagnostics }),
  });
  for (const secondary of new Set([
    ...failure.secondaryFailures,
    ...primary.secondaryFailures,
  ]))
    timedOut.retainSecondaryFailure(secondary);
  return failure.cleanupIncomplete
    ? analysisErrorWithCleanupDependencies(timedOut, failure, operation)
    : timedOut;
};
