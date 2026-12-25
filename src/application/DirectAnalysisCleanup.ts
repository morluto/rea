import { AnalysisCleanupRelease } from "../domain/analysisCleanupRelease.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { childFailureDiagnostics } from "../domain/analysisErrorProjection.js";
import type { AnalysisResultWithSources } from "./investigation/recordEvidenceSources.js";
import {
  analysisErrorUserMessage,
  composedCallerGuidance,
} from "../domain/analysisErrorPresentation.js";
import { jsonValueSchema, type JsonValue } from "../domain/jsonValue.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { err, ok, type Result } from "../domain/result.js";
import type { AnalysisExecution } from "../ports/AnalysisProvider.js";
import type { BinarySessionPort } from "./binary/BinarySessionPort.js";
import {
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
    ? failedFinalization(error)
    : analysisErrorWithCloseRejection(result.error, error),
  cleanup: { error, result },
  ...(callerInputPath === undefined ? {} : { callerInputPath }),
});

export const withSessionCleanup = async <Value, CleanupFailure = Value>(
  session: Pick<BinarySessionPort, "close">,
  operation: () => Promise<Value>,
  onCleanupFailure: (value: Value, error: AnalysisError) => CleanupFailure,
  retainCleanup?: (error: AnalysisError, retry: () => Promise<void>) => void,
): Promise<Value | CleanupFailure> => {
  const release =
    retainCleanup === undefined ? undefined : new AnalysisCleanupRelease();
  const close = async () => {
    try {
      const closed = await session.close();
      if (closed.ok) release?.confirm();
      return closed;
    } catch (cause: unknown) {
      if (cause instanceof AnalysisError) return err(cause);
      const failure = new ProviderCleanupError(
        "rea",
        ["binary-session"],
        { reason: "binary session close rejected unexpectedly" },
        { cause },
      );
      return err(release?.bind(failure) ?? failure);
    }
  };
  let outcome: Result<Value, unknown>;
  try {
    outcome = ok(await operation());
  } catch (cause: unknown) {
    outcome = err(cause);
  }
  const closed = await close();
  if (!closed.ok)
    retainCleanup?.(closed.error, async () => {
      const retried = await close();
      if (!retried.ok) throw retried.error;
    });
  if (!outcome.ok) {
    if (!closed.ok)
      throw new AggregateError(
        [outcome.error, closed.error],
        "Analysis and provider cleanup both failed",
        { cause: outcome.error },
      );
    throw outcome.error;
  }
  return closed.ok
    ? outcome.value
    : onCleanupFailure(outcome.value, closed.error);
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
