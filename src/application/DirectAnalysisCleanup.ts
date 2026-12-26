import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { childFailureDiagnostics } from "../domain/analysisErrorProjection.js";
import type { AnalysisResultWithSources } from "./investigation/recordEvidenceSources.js";
import {
  analysisErrorUserMessage,
  composedCallerGuidance,
} from "../domain/analysisErrorPresentation.js";
import { jsonValueSchema, type JsonValue } from "../domain/jsonValue.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { err, type Result } from "../domain/result.js";
import type { AnalysisExecution } from "../ports/AnalysisProvider.js";
import type { BinarySessionPort } from "./binary/BinarySessionPort.js";
import {
  analysisErrorWithCloseRejection,
  withInheritedCleanupOwnership,
} from "../domain/analysisErrorCleanup.js";

export interface DirectAnalysisContext {
  readonly snapshotAvailable?: true;
  readonly callerInputPath?: string;
  readonly cleanup?: {
    readonly error: AnalysisError;
    readonly result: Result<JsonValue, AnalysisError>;
  };
}

export type DirectAnalysisResult<Value> = AnalysisResultWithSources<Value> &
  DirectAnalysisContext;

export const directAnalysisFailure = (
  error: AnalysisError,
  callerInputPath: string,
) => ({ ok: false as const, error, callerInputPath });

export const directAnalysisCleanupFailure = (
  result: Result<JsonValue, AnalysisError>,
  error: AnalysisError,
  callerInputPath?: string,
) => ({
  ok: false as const,
  error: result.ok
    ? failedFinalization(error)
    : analysisErrorWithCloseRejection(result.error, error),
  cleanup: { error, result },
  ...(callerInputPath === undefined ? {} : { callerInputPath }),
});

export const withSessionCleanup = async <Value, CleanupFailure = Value>(
  session: Pick<BinarySessionPort, "close">,
  operation: () => Promise<Value>,
  onCleanupFailure: (value: Value, error: AnalysisError) => CleanupFailure,
): Promise<Value | CleanupFailure> => {
  let value: Value;
  try {
    value = await operation();
  } catch (cause: unknown) {
    const closed = await session.close();
    if (!closed.ok)
      throw new AggregateError(
        [cause, closed.error],
        "Analysis and provider cleanup both failed",
        { cause },
      );
    throw cause;
  }
  const closed = await session.close();
  return closed.ok ? value : onCleanupFailure(value, closed.error);
};

const failedFinalization = (
  error: AnalysisError,
  completed?: JsonValue,
): AnalysisError => {
  const failure = new ProviderAdapterError(
    error instanceof ProviderAdapterError ? error.providerId : "rea",
    "close_binary",
    {
      cleanupPrimary: error,
      cause: error,
      ...composedCallerGuidance({ remediation: error }),
      cleanup: {
        reason: analysisErrorUserMessage(error, "invocation"),
        resources: error.cleanupResources,
      },
      ...childFailureDiagnostics(
        { cleanup_error: { error } },
        completed === undefined
          ? undefined
          : { partial_observation: completed },
      ),
    },
  );
  return withInheritedCleanupOwnership(failure, error);
};

export const managedAnalysisCleanupFailure = (
  result: Result<AnalysisExecution, AnalysisError>,
  error: AnalysisError,
): Result<AnalysisExecution, AnalysisError> =>
  err(
    result.ok
      ? failedFinalization(error, jsonValueSchema.parse(result.value))
      : analysisErrorWithCloseRejection(result.error, error),
  );
