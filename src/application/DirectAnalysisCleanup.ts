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
import {
  retainCloseOutcome,
  type EngineCloseReport,
} from "../domain/engineCloseReport.js";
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
  options: {
    readonly retained?: {
      readonly scope: RetainedResourceScope;
      readonly resource: string;
      readonly translateFailure: (cause: unknown) => AnalysisError;
    };
    readonly onClosed?: (report: EngineCloseReport | null) => void;
  } = {},
): Promise<Value | CleanupFailure> => {
  const { retained } = options;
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
    if (closed.ok) throw outcome.error;
    const cause = new AggregateError(
      [outcome.error, closed.error],
      "Analysis and provider cleanup both failed",
      { cause: outcome.error },
    );
    if (retained === undefined) throw cause;
    throw failedOperation(
      retained.translateFailure(outcome.error),
      closed.error,
      release,
      cause,
    );
  }
  if (!closed.ok) return onCleanupFailure(outcome.value, closed.error, release);
  options.onClosed?.(closed.value);
  return outcome.value;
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
  return retainCloseOutcome(
    withInheritedCleanupOwnership(failure, error),
    err(error),
  );
};

const failedOperation = (
  primary: AnalysisError,
  error: AnalysisError,
  release: AnalysisCleanupRelease | undefined,
  cause?: AggregateError,
): AnalysisError => {
  const failure = analysisErrorWithCloseRejection(
    primary,
    error,
    "close_binary",
    cause,
  );
  if (release !== undefined && !error.cleanupIncomplete) {
    release.bind(failure);
    withInheritedCleanupOwnership(failure, primary);
  }
  return failure;
};

export const managedAnalysisCleanupFailure = (
  result: Result<AnalysisExecution, AnalysisError>,
  error: AnalysisError,
  release?: AnalysisCleanupRelease,
): Result<AnalysisExecution, AnalysisError> => {
  if (!result.ok) return err(failedOperation(result.error, error, release));
  const failure = failedFinalization(
    error,
    jsonValueSchema.parse(result.value),
  );
  if (!error.cleanupIncomplete) release?.bind(failure);
  return err(failure);
};
