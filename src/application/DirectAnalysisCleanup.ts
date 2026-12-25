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
import type {
  AnalysisExecution,
  RetainedResourceScope,
} from "../ports/AnalysisProvider.js";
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
  onCleanupFailure: (
    value: Value,
    error: AnalysisError,
    release?: AnalysisCleanupRelease,
  ) => CleanupFailure,
  retained?: {
    readonly scope: RetainedResourceScope;
    readonly resource: string;
  },
): Promise<Value | CleanupFailure> => {
  const release =
    retained === undefined ? undefined : new AnalysisCleanupRelease();
  const close = async () => {
    let closed: Awaited<ReturnType<typeof session.close>>;
    try {
      closed = await session.close();
    } catch (cause: unknown) {
      closed = err(
        cause instanceof AnalysisError
          ? cause
          : new ProviderCleanupError(
              "rea",
              ["binary-session"],
              { reason: "binary session close rejected unexpectedly" },
              { cause },
            ),
      );
    }
    if (closed.ok) release?.confirm();
    else release?.bindUnowned(closed.error);
    return closed;
  };
  let outcome: Result<Value, unknown>;
  try {
    outcome = ok(await operation());
  } catch (cause: unknown) {
    outcome = err(cause);
  }
  const closed = await close();
  if (!closed.ok && retained !== undefined) {
    let failure = closed.error;
    retained.scope.retain(
      {
        get cleanupResources() {
          const resources = failure.cleanupResources;
          return resources.length === 0 ? undefined : resources;
        },
        async close() {
          const retried = await close();
          if (!retried.ok) {
            failure = retried.error;
            throw failure;
          }
        },
      },
      retained.resource,
    );
  }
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
    : onCleanupFailure(outcome.value, closed.error, release);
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
  release?: AnalysisCleanupRelease,
): Result<AnalysisExecution, AnalysisError> => {
  const failure = result.ok
    ? failedFinalization(error, jsonValueSchema.parse(result.value))
    : analysisErrorWithCloseRejection(result.error, error);
  if (release !== undefined && !error.cleanupIncomplete) {
    release.bind(failure);
    if (!result.ok) withInheritedCleanupOwnership(failure, result.error);
  }
  return err(failure);
};
