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
import type { JvmOperation } from "../domain/jvm/jvmAnalysis.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import type { ProviderFailureDialect } from "../providers/classifyProviderFailure.js";
import { processInspectionCancellationError } from "../providers/OwnedCommandCleanup.js";
import { VINEFLOWER_PROVIDER_IDENTITY } from "./VineflowerProviderIdentity.js";

export const VERSION_PROBE_MS = 20_000;
export const TIMEOUT_MS = 600_000;
export const DIAGNOSTIC_BYTES = 4 * 1024 * 1024;

export const vineflowerFailureDialect = (
  operation: JvmOperation,
  timeoutMs: number,
  signal?: AbortSignal,
): ProviderFailureDialect => ({
  providerId: VINEFLOWER_PROVIDER_IDENTITY.id,
  operation,
  command: () => ({
    operation,
    capturedOutput: capturedProviderOutput,
    timeout: {
      ms: timeoutMs,
      remediationAction: `The Vineflower ${timeoutMs === VERSION_PROBE_MS ? "version probe" : "decompilation command"} reached its fixed ${String(timeoutMs)} ms deadline (no runtime override). Check the selected launcher and Java installation. For decompilation, select a smaller complete artifact if it answers the same question.`,
    },
    outputLimit: {
      reason: "Vineflower diagnostics exceeded the retained output budget",
      limits: { diagnostic_bytes: DIAGNOSTIC_BYTES },
      recovery: fixedAllowanceOptions(
        "The Vineflower diagnostic capture",
        "capture",
        {
          limit: DIAGNOSTIC_BYTES,
          unit: "bytes",
          narrowing:
            "Check that the launcher writes only Vineflower diagnostics. Select a smaller complete artifact when it answers the same question.",
        },
      ),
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
