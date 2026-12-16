import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import {
  ProcessOwnershipInspectionCancelled,
  ProcessOwnershipIdentityBatchFailure,
} from "../process/ProcessInspectionCancellation.js";
import {
  processInspectionCleanupFailures,
  processInspectionCancellations,
  type ProcessInspectionFailure,
} from "../process/ProcessInspectionCleanup.js";
import {
  type ArtifactResourceScope,
  AnalysisCleanupLease,
} from "../resources/index.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { jsonValueSchema } from "../domain/jsonValue.js";
import {
  AnalysisError,
  type AnalysisCapturedOutput,
} from "../domain/analysisErrorBase.js";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { DarwinProcessOwnershipInspectionError } from "../process/DarwinProcessRunTokenReader.js";
import { OwnedCommandFailure } from "../process/OwnedCommand.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import {
  providerOutcomeOf,
  type ProviderOutcome,
} from "../process/ProviderOutcome.js";
import { errorMessage } from "../kernel/errorMessage.js";

/** Transfer exact helper and command cleanup capabilities to the caller's scope. */
export const retainOwnedCommandCleanup = (
  cause: unknown,
  resourceOwner: RetainedResourceScope,
  providerId: string,
  operation: string,
  /**
   * Output of a run that completed, for a caller whose command cleanup error
   * is the primary report; a secondary cleanup leaves output to its primary.
   */
  completed?: { readonly capturedOutput: AnalysisCapturedOutput },
): readonly AnalysisError[] => {
  const commandFailure =
    cause instanceof OwnedCommandFailure ? cause : undefined;
  const cleanups: AnalysisError[] = [];
  for (const preparation of processInspectionCleanupFailures(
    processInspectionFailure(cause),
  )) {
    const darwin = preparation instanceof DarwinProcessOwnershipInspectionError;
    const owner = darwin ? preparation.cleanupOwner : preparation.owner;
    const cleanup = darwin
      ? (preparation.cleanupFailure ??
        new ProviderCleanupError(
          providerId,
          ["process ownership inspection"],
          { reason: preparation.message },
          { cause: preparation, operation },
        ))
      : new ProviderCleanupError(
          providerId,
          [preparation.path],
          {
            reason: errorMessage(preparation.cleanupCause),
          },
          { cause: preparation, operation },
        );
    cleanups.push(cleanup);
    // An observed cleanup failure without a transferred owner remains unresolved.
    if (owner === undefined) continue;
    const lease = new AnalysisCleanupLease(() => owner.close(), cleanup);
    lease.bindCleanupError(cleanup);
    resourceOwner.retain(
      {
        close: () => lease.release(),
        get cleanupResources() {
          return lease.released ? [] : cleanup.cleanupResources;
        },
      },
      cleanup.cleanupResources[0] ?? "process ownership inspection",
    );
  }
  if (
    commandFailure !== undefined &&
    (commandFailure.cleanupOwner !== undefined ||
      commandFailure.cleanupFailure !== null)
  ) {
    const supervisor = commandFailure.cleanupOwner;
    const failureForStop = (
      reason: string,
      result: OwnedCommandFailure["cleanupResult"],
    ): ProviderCleanupError =>
      new ProviderCleanupError(
        providerId,
        commandFailure.resources,
        {
          reason,
          ...(result === undefined
            ? {}
            : {
                process_cleanup: jsonValueSchema.parse(result),
              }),
        },
        {
          cause,
          operation,
          ...(completed === undefined
            ? {}
            : { capturedOutput: completed.capturedOutput }),
        },
      );
    const cleanup = failureForStop(
      commandFailure.cleanupFailure ??
        "Provider prerequisite cleanup remains incomplete",
      commandFailure.cleanupResult,
    );
    cleanups.push(cleanup);
    if (supervisor === undefined) return cleanups;
    const lease = new AnalysisCleanupLease(async () => {
      const stopped = await supervisor.stop();
      if (stopped.status === "incomplete") {
        const failure = failureForStop(stopped.reason, stopped.cleanupResult);
        failure.bindCleanupResourceOwner(lease);
        lease.bindCleanupError(failure);
        throw failure;
      }
    }, commandFailure.resources);
    cleanup.bindCleanupResourceOwner(lease);
    lease.bindCleanupError(cleanup);
    resourceOwner.retain(
      {
        close: () => lease.release(),
        get cleanupResources() {
          return lease.released ? [] : (lease.cleanupResources ?? []);
        },
      },
      commandFailure.resources[0] ?? "Provider prerequisite process",
    );
  }
  return cleanups;
};

/** A cancellation keeps its exact inspection record without exposing machine observations. */
class ProcessInspectionAnalysisCancelledError extends AnalysisCancelledError {
  constructor(
    operation: string,
    readonly inspectionFailure: ProcessInspectionFailure,
    reason: unknown,
  ) {
    super(operation, {
      cause: reason,
      ...(inspectionFailure instanceof DarwinProcessOwnershipInspectionError &&
      inspectionFailure.capturedOutput !== undefined
        ? { capturedOutput: inspectionFailure.capturedOutput }
        : {}),
      ...(inspectionFailure instanceof ProcessOwnershipIdentityBatchFailure
        ? {
            diagnostics: {
              retained_observation_count: inspectionFailure.observations.size,
              rejected_request_count: inspectionFailure.failures.length,
            },
          }
        : {}),
    });
  }
}

export const processInspectionFailure = (
  cause: unknown,
): ProcessInspectionFailure | undefined => {
  const failure =
    cause instanceof OwnedCommandFailure ? cause.preparationFailure : cause;
  return failure instanceof ProcessOwnershipInspectionCancelled ||
    failure instanceof ProcessOwnershipIdentityBatchFailure ||
    failure instanceof DarwinProcessOwnershipInspectionError ||
    failure instanceof RegularFileCleanupFailure
    ? failure
    : undefined;
};

export const processInspectionCancellationError = (
  cause: unknown,
  operation: string,
): ProcessInspectionAnalysisCancelledError | undefined => {
  if (cause instanceof OwnedCommandFailure && cause.reason === "timeout")
    return undefined;
  const failure = processInspectionFailure(cause);
  if (failure instanceof DarwinProcessOwnershipInspectionError)
    return failure.origin !== "cancelled" || failure.cancellation === undefined
      ? undefined
      : new ProcessInspectionAnalysisCancelledError(
          operation,
          failure,
          failure.cancellation.reason,
        );
  if (
    failure instanceof ProcessOwnershipInspectionCancelled ||
    (failure instanceof ProcessOwnershipIdentityBatchFailure &&
      failure.origin === "cancelled")
  )
    return new ProcessInspectionAnalysisCancelledError(
      operation,
      failure,
      failure.reason,
    );
  return undefined;
};

/**
 * Transfer helper and command cleanup owners to an artifact scope, which
 * retries them before its next operation and on close. Returns the unresolved
 * cleanup failures, each bound to its retained owner.
 */
export const retainArtifactCommandCleanup = (
  cause: unknown,
  resources: ArtifactResourceScope,
  operation: string,
  completed?: Parameters<typeof retainOwnedCommandCleanup>[4],
): readonly AnalysisError[] =>
  retainOwnedCommandCleanup(
    cause,
    {
      retain: (owner, resource) =>
        resources.retain({
          kind: "lease",
          resource,
          lease: AnalysisCleanupLease.forCloseOwner(owner, resource),
        }),
      run: (work) => work(),
    },
    "process-ownership",
    operation,
    completed,
  );

/** Bind explicit inspection owners to an artifact scope while preserving the caller's primary. */
export const retainProcessInspectionCleanup = (
  cause: unknown,
  primary: AnalysisError,
  resources: ArtifactResourceScope,
  operation: string,
): AnalysisError => {
  const failures = retainArtifactCommandCleanup(cause, resources, operation);
  for (const failure of failures)
    primary = analysisErrorWithCleanupDependencies(primary, failure, operation);
  return bindProcessInspectionCancellations(cause, primary, operation);
};

/** Project a command failure and adopt its unresolved cleanup exactly once. */
export const projectArtifactCommandFailure = (
  cause: unknown,
  resources: ArtifactResourceScope,
  operation: string,
  classify: (outcome: ProviderOutcome | undefined) => AnalysisError | undefined,
): unknown => {
  if (cause instanceof AnalysisError) return cause;
  const outcome = providerOutcomeOf(cause);
  // A command that exited 0 failed only because its cleanup is unproven.
  if (
    outcome?.kind === "exited" &&
    outcome.exitCode === 0 &&
    outcome.signal === null
  ) {
    const [cleanup, ...more] = retainArtifactCommandCleanup(
      cause,
      resources,
      operation,
      outcome.output === undefined
        ? undefined
        : { capturedOutput: capturedProviderOutput(outcome.output.snapshot) },
    );
    if (cleanup !== undefined)
      return more.reduce(
        (primary, failure) =>
          analysisErrorWithCleanupDependencies(primary, failure, operation),
        cleanup,
      );
  }
  const primary =
    processInspectionCancellationError(cause, operation) ?? classify(outcome);
  return primary === undefined
    ? cause
    : retainProcessInspectionCleanup(cause, primary, resources, operation);
};

/** Project recorded cancellation facts without adopting cleanup a second time. */
export const bindProcessInspectionCancellations = (
  cause: unknown,
  primary: AnalysisError,
  operation: string,
): AnalysisError => {
  const preparation = processInspectionFailure(cause);
  if (
    preparation instanceof DarwinProcessOwnershipInspectionError &&
    preparation.capturedOutput !== undefined
  )
    primary.retainCapturedOutput(preparation.capturedOutput);
  if (preparation === undefined) return primary;
  for (const cancellation of processInspectionCancellations(preparation))
    primary = analysisErrorWithCancellation(
      primary,
      new ProcessInspectionAnalysisCancelledError(
        operation,
        preparation,
        cancellation.reason,
      ),
    );
  return primary;
};
