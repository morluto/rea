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
  analysisErrorWithCleanupFailure,
  analysisErrorWithCloseRejection,
  withInheritedCleanupOwnership,
} from "../domain/analysisErrorCleanup.js";

export interface DirectAnalysisContext {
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
    ? error
    : analysisErrorWithCleanupFailure(result.error, error),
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

export const managedAnalysisCleanupFailure = (
  result: Result<AnalysisExecution, AnalysisError>,
  error: AnalysisError,
): Result<AnalysisExecution, AnalysisError> => {
  if (!result.ok)
    return err(analysisErrorWithCloseRejection(result.error, error));
  const failure = new ProviderAdapterError(
    error instanceof ProviderAdapterError ? error.providerId : "rea",
    "close_binary",
    {
      cause: error,
      ...composedCallerGuidance({ remediation: error }),
      cleanup: {
        reason: analysisErrorUserMessage(error, "invocation"),
        resources: error.cleanupResources,
      },
      ...childFailureDiagnostics(
        { cleanup_error: { error } },
        { partial_observation: jsonValueSchema.parse(result.value) },
      ),
    },
  );
  return err(withInheritedCleanupOwnership(failure, error));
};
