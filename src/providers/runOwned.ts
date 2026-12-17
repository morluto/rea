import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
  ArtifactReaderFailure,
} from "../resources/index.js";
import {
  AnalysisError,
  primaryAnalysisError,
  type AnalysisPartialObservation,
  type AnalysisCapturedOutput,
  type AnalysisErrorOptions,
} from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import {
  AnalysisCancelledError,
  AnalysisTimeoutError,
  cancelledBy,
  isAborted,
  OwnerCancellation,
  type AnalysisTimeoutRecovery,
} from "../domain/analysisErrorCore.js";
import type { Deadline } from "../domain/deadline.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { Result } from "../domain/result.js";
import { classifyProviderFailure } from "./classifyProviderFailure.js";
import { artifactCloseFailureDialect } from "./artifactCloseFailure.js";

export type CleanupOutcome =
  | { readonly kind: "released" }
  | { readonly kind: "retained"; readonly failure: AnalysisError };

export type Finalized<Value> =
  | {
      readonly kind: "completed";
      readonly value: Value;
      readonly lateCancellation?: unknown;
    }
  | {
      readonly kind: "completed-cleanup-retained";
      readonly value: Value;
      readonly error: AnalysisError;
    }
  | {
      readonly kind: "cancelled";
      readonly error: AnalysisError;
      readonly cleanup: CleanupOutcome;
    }
  | {
      readonly kind: "failed";
      readonly error: AnalysisError;
      readonly cleanup: CleanupOutcome;
    };

export interface RecoveredCompletion<Value> {
  readonly value: Value;
  readonly cancellationDiagnostics?: Readonly<Record<string, JsonValue>>;
}

export type CompletedValueReplacement = "cancellation" | "failure";

export type CompletedValueRecord<Value> =
  | {
      readonly partial: (
        value: Value,
        replacedBy: CompletedValueReplacement,
      ) => AnalysisPartialObservation;
      readonly diagnostics?: never;
    }
  | {
      readonly diagnostics: (
        value: Value,
        replacedBy: CompletedValueReplacement,
      ) => Readonly<Record<string, JsonValue>> | undefined;
      readonly partial?: never;
    };

type KeptCompletion = Pick<
  AnalysisErrorOptions,
  "partialObservation" | "diagnostics" | "capturedOutput"
>;

export type RunOwnedOptions<Value> = RunOwnedBaseOptions<Value> &
  CompletedValueRecord<Value>;

interface RunOwnedBaseOptions<Value> {
  readonly providerId: string;
  readonly operation: string;
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: Deadline | undefined;
  readonly timeoutRecovery?: AnalysisTimeoutRecovery | undefined;
  readonly close?: (primary: Result<Value, AnalysisError>) => Promise<void>;
  readonly cleanupFailureBeforeCancellation?: true;
  readonly composeCleanupFailure?: (
    primary: AnalysisError,
    cleanup: AnalysisError,
  ) => AnalysisError;
  readonly capturedOutput?: (
    value: Value,
    replacedBy: CompletedValueReplacement,
  ) => AnalysisCapturedOutput | undefined;
  readonly fallbackResource?: string;
  readonly cleanupLeases?: readonly AnalysisCleanupLease[];
  readonly commit?: (value: Value) => Promise<void>;
  /** The producer can return success only after committing its output. */
  readonly successIsCommitted?: true;
  /** Observe the primary outcome before close may change its cleanup status. */
  readonly inspectPrimary?: (primary: Result<Value, AnalysisError>) => void;
  readonly recoverCompleted?: (
    primary: AnalysisError,
    observed: {
      readonly cleanupResolvedByClose: boolean;
      readonly cleanup: CleanupOutcome;
    },
  ) => RecoveredCompletion<Value> | undefined;
}

const keepCompleted = <Value>(
  record: RunOwnedOptions<Value>,
  value: Value,
  replacedBy: CompletedValueReplacement,
  priorDiagnostics?: Readonly<Record<string, JsonValue>>,
): KeptCompletion => {
  const capturedOutput = record.capturedOutput?.(value, replacedBy);
  const observation = record.partial?.(value, replacedBy);
  const recorded = record.diagnostics?.(value, replacedBy);
  const diagnostics =
    priorDiagnostics === undefined
      ? recorded
      : { ...priorDiagnostics, ...recorded };
  return {
    ...(observation === undefined ? {} : { partialObservation: observation }),
    ...(diagnostics === undefined ? {} : { diagnostics }),
    ...(capturedOutput === undefined ? {} : { capturedOutput }),
  };
};

const retainCompleted = (
  error: AnalysisError,
  kept: KeptCompletion,
): AnalysisError => {
  if (kept.partialObservation !== undefined)
    error.retainPartialObservation(kept.partialObservation);
  if (kept.diagnostics !== undefined) error.retainDiagnostics(kept.diagnostics);
  if (kept.capturedOutput !== undefined)
    error.retainCapturedOutput(kept.capturedOutput);
  return error;
};

const closeFailure = (
  cause: unknown,
  options: Pick<
    RunOwnedBaseOptions<unknown>,
    "providerId" | "operation" | "fallbackResource"
  >,
): AnalysisError => {
  return classifyProviderFailure(
    cause,
    artifactCloseFailureDialect(
      options.providerId,
      options.operation,
      cause instanceof ArtifactReaderFailure
        ? (options.fallbackResource ?? `${options.operation} resources`)
        : [],
    ),
  );
};

const boundWork = (
  signal: AbortSignal | undefined,
  deadline: Deadline | undefined,
): {
  readonly signal: AbortSignal | undefined;
  readonly elapsed: () => boolean;
  readonly stop: () => void;
} => {
  if (deadline === undefined)
    return { signal, elapsed: () => false, stop: () => undefined };
  const budget = new AbortController();
  if (deadline.expired()) budget.abort(OwnerCancellation.deadlineElapsed);
  const timer = setTimeout(
    () => budget.abort(OwnerCancellation.deadlineElapsed),
    deadline.remainingMs(),
  );
  return {
    signal:
      signal === undefined
        ? budget.signal
        : AbortSignal.any([signal, budget.signal]),
    elapsed: () => isAborted(budget.signal) || deadline.expired(),
    stop: () => clearTimeout(timer),
  };
};

const closeWithin = async <Value>(
  options: Pick<
    RunOwnedBaseOptions<Value>,
    | "close"
    | "deadline"
    | "cleanupLeases"
    | "providerId"
    | "operation"
    | "fallbackResource"
  >,
  primary: Result<Value, AnalysisError>,
): Promise<AnalysisError | undefined> => {
  if (options.close === undefined) return undefined;
  const closing = options.close(primary);
  const deadline = options.deadline;
  if (deadline === undefined) {
    await closing;
    return undefined;
  }
  const finalize = deadline.beginFinalize();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"expired">((resolve) => {
    timer = setTimeout(() => resolve("expired"), finalize.remainingMs());
  });
  try {
    if ((await Promise.race([closing, expired])) !== "expired")
      return undefined;
  } finally {
    clearTimeout(timer);
  }
  const supplied =
    options.cleanupLeases !== undefined && options.cleanupLeases.length > 0
      ? options.cleanupLeases
      : undefined;
  const leases = supplied ?? [
    new AnalysisCleanupLease(
      () => closing,
      [options.fallbackResource ?? `${options.operation} resources`],
    ),
  ];
  const resources = leases.flatMap((lease) => lease.cleanupResources ?? []);
  const failure = new ProviderCleanupError(
    options.providerId,
    resources.length > 0
      ? resources
      : [options.fallbackResource ?? `${options.operation} resources`],
    {
      reason: `Cleanup did not finish within its ${String(finalize.workMs)} ms finalize budget`,
    },
    { operation: options.operation },
  );
  new AnalysisCleanupLeaseGroup(failure, leases);
  if (supplied === undefined) {
    let late: AnalysisError | undefined;
    failure.bindCleanupReleaseClaim({
      get cleanupReleased() {
        return late !== undefined && !late.cleanupIncomplete;
      },
    });
    void leases[0]!.release().catch((cause: unknown) => {
      const rejection = closeFailure(cause, options);
      const readerLeases =
        cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined
          ? cause.cleanupLeases
          : undefined;
      if (readerLeases !== undefined)
        new AnalysisCleanupLeaseGroup(rejection, readerLeases);
      if (!rejection.carriesCleanup) return;
      late = rejection;
      if (cause instanceof AnalysisError || readerLeases !== undefined)
        failure.bindCleanupResourceOwner(rejection);
    });
  } else void closing.catch(() => undefined);
  return failure;
};

export const runOwned = async <Value>(
  work: (
    signal: AbortSignal | undefined,
  ) => Promise<Result<Value, AnalysisError>>,
  options: RunOwnedOptions<Value>,
): Promise<Finalized<Value>> => {
  const bound = boundWork(options.signal, options.deadline);
  let primary: Result<Value, AnalysisError>;
  try {
    primary = await work(bound.signal);
  } catch (cause) {
    primary = {
      ok: false,
      error:
        cause instanceof AnalysisError
          ? cause
          : bound.elapsed() && cause === OwnerCancellation.deadlineElapsed
            ? cancelledBy(options.operation, OwnerCancellation.deadlineElapsed)
            : new ProviderAdapterError(options.providerId, options.operation, {
                cause,
              }),
    };
  }
  bound.stop();
  const budgetElapsed = bound.elapsed();
  const workTimedOut = budgetElapsed && !isAborted(options.signal);
  let committed = primary.ok && options.successIsCommitted === true;
  const commit = async (
    value: Value,
  ): Promise<Result<Value, AnalysisError>> => {
    try {
      await options.commit!(value);
      committed = true;
      return { ok: true, value };
    } catch (cause) {
      const kept = keepCompleted(options, value, "failure");
      return {
        ok: false,
        error:
          cause instanceof AnalysisError
            ? retainCompleted(cause, kept)
            : new ProviderAdapterError(options.providerId, options.operation, {
                cause,
                ...kept,
              }),
      };
    }
  };
  if (
    primary.ok &&
    !committed &&
    options.commit !== undefined &&
    !isAborted(options.signal) &&
    !workTimedOut
  )
    primary = await commit(primary.value);
  options.inspectPrimary?.(primary);
  const hadIncompleteCleanup = !primary.ok && primary.error.cleanupIncomplete;
  let cleanup: CleanupOutcome = { kind: "released" };
  try {
    const unfinished =
      options.close === undefined
        ? undefined
        : await closeWithin(options, primary);
    if (unfinished !== undefined)
      cleanup = { kind: "retained", failure: unfinished };
  } catch (cause) {
    const failure = closeFailure(cause, options);
    const leases =
      options.cleanupLeases ??
      (cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined
        ? cause.cleanupLeases
        : undefined);
    if (leases !== undefined) new AnalysisCleanupLeaseGroup(failure, leases);
    cleanup = { kind: "retained", failure };
  }
  const signal = options.signal;
  let outcome:
    | {
        readonly ok: true;
        readonly value: Value;
        readonly diagnostics?: Readonly<Record<string, JsonValue>>;
      }
    | { readonly ok: false; readonly error: AnalysisError } = primary;
  if (!primary.ok) {
    if (isAborted(signal))
      analysisErrorWithCancellation(
        primary.error,
        cancelledBy(options.operation, signal),
      );
    const recovered = options.recoverCompleted?.(primary.error, {
      cleanupResolvedByClose:
        hadIncompleteCleanup && !primary.error.cleanupIncomplete,
      cleanup,
    });
    if (recovered !== undefined)
      outcome = {
        ok: true,
        value: recovered.value,
        ...(recovered.cancellationDiagnostics === undefined
          ? {}
          : { diagnostics: recovered.cancellationDiagnostics }),
      };
  }
  if (
    outcome.ok &&
    !primary.ok &&
    options.commit !== undefined &&
    !isAborted(signal) &&
    !workTimedOut
  ) {
    const publication = await commit(outcome.value);
    if (!publication.ok) {
      outcome = publication;
      if (isAborted(signal))
        analysisErrorWithCancellation(
          publication.error,
          cancelledBy(options.operation, signal),
        );
    }
  }
  const budgetCancellation = (error: AnalysisError): boolean => {
    const primaryError = primaryAnalysisError(error);
    return (
      primaryError instanceof AnalysisCancelledError &&
      primaryError.cause === OwnerCancellation.deadlineElapsed
    );
  };
  const replacing = (
    replaced: AnalysisError,
    replacement: AnalysisError,
  ): AnalysisError => {
    for (const secondary of new Set([
      ...replaced.secondaryFailures,
      ...primaryAnalysisError(replaced).secondaryFailures,
    ]))
      replacement.retainSecondaryFailure(secondary);
    return replaced.cleanupIncomplete
      ? analysisErrorWithCleanupDependencies(
          replacement,
          replaced,
          options.operation,
        )
      : replacement;
  };
  if (budgetElapsed && isAborted(signal)) {
    if (!outcome.ok && budgetCancellation(outcome.error))
      outcome = {
        ok: false,
        error: replacing(
          outcome.error,
          cancelledBy(options.operation, signal, {
            ...(outcome.error.partialObservation === undefined
              ? {}
              : { partialObservation: outcome.error.partialObservation }),
            ...(outcome.error.diagnostics === undefined
              ? {}
              : { diagnostics: outcome.error.diagnostics }),
            ...(outcome.error.capturedOutput === undefined
              ? {}
              : { capturedOutput: outcome.error.capturedOutput }),
          }),
        ),
      };
  } else if (workTimedOut && options.deadline !== undefined) {
    const timeout = (
      replaced: Partial<
        Pick<
          AnalysisError,
          "partialObservation" | "diagnostics" | "capturedOutput"
        >
      >,
      cause?: unknown,
    ): AnalysisTimeoutError => {
      const recovery = options.timeoutRecovery ?? {};
      const diagnostics =
        replaced.diagnostics === undefined || recovery.diagnostics === undefined
          ? (recovery.diagnostics ?? replaced.diagnostics)
          : { ...replaced.diagnostics, ...recovery.diagnostics };
      return new AnalysisTimeoutError(
        options.operation,
        options.deadline!.workMs,
        {
          ...recovery,
          ...(cause === undefined ? {} : { cause }),
          ...(replaced.partialObservation === undefined
            ? {}
            : { partialObservation: replaced.partialObservation }),
          ...(diagnostics === undefined ? {} : { diagnostics }),
          ...(replaced.capturedOutput === undefined
            ? {}
            : { capturedOutput: replaced.capturedOutput }),
        },
      );
    };
    if (outcome.ok && !committed) {
      outcome = {
        ok: false,
        error: timeout(
          keepCompleted(options, outcome.value, "failure", outcome.diagnostics),
        ),
      };
    } else if (!outcome.ok && budgetCancellation(outcome.error))
      outcome = {
        ok: false,
        error: replacing(outcome.error, timeout(outcome.error, outcome.error)),
      };
  }
  if (
    cleanup.kind === "released" &&
    !outcome.ok &&
    outcome.error.cleanupIncomplete
  )
    cleanup = { kind: "retained", failure: outcome.error };
  let cancelled =
    !outcome.ok &&
    primaryAnalysisError(outcome.error) instanceof AnalysisCancelledError;
  if (outcome.ok && isAborted(signal)) {
    if (committed && cleanup.kind === "released")
      return {
        kind: "completed",
        value: outcome.value,
        lateCancellation: signal.reason,
      };
    if (
      cleanup.kind === "retained" &&
      options.cleanupFailureBeforeCancellation === true
    ) {
      analysisErrorWithCancellation(
        cleanup.failure,
        cancelledBy(options.operation, signal),
      );
    } else if (!committed) {
      cancelled = true;
      outcome = {
        ok: false,
        error: cancelledBy(
          options.operation,
          signal,
          keepCompleted(
            options,
            outcome.value,
            "cancellation",
            outcome.diagnostics,
          ),
        ),
      };
    }
  }
  if (cleanup.kind === "retained") {
    if (outcome.ok)
      return {
        kind: "completed-cleanup-retained",
        value: outcome.value,
        error: retainCompleted(
          cleanup.failure,
          keepCompleted(options, outcome.value, "failure"),
        ),
      };
    return {
      kind: cancelled ? "cancelled" : "failed",
      error:
        cleanup.failure === outcome.error
          ? outcome.error
          : analysisErrorWithCleanupDependencies(
              outcome.error,
              cleanup.failure,
              options.operation,
              options.composeCleanupFailure,
            ),
      cleanup,
    };
  }
  if (outcome.ok) return { kind: "completed", value: outcome.value };
  return {
    kind: cancelled ? "cancelled" : "failed",
    error: outcome.error,
    cleanup,
  };
};

export const finalizedResult = <Value>(
  finalized: Finalized<Value>,
): Result<Value, AnalysisError> =>
  finalized.kind === "completed"
    ? { ok: true, value: finalized.value }
    : { ok: false, error: finalized.error };
