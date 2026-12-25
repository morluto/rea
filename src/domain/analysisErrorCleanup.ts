import type { JsonValue } from "./jsonValue.js";
import { ProviderAdapterError } from "./providerAdapterError.js";
import { ProviderCleanupError } from "./providerCleanupError.js";
import { childFailureDiagnostics } from "./analysisErrorProjection.js";
import type {
  AnalysisError,
  AnalysisErrorOptions,
} from "./analysisErrorBase.js";
import {
  analysisErrorUserMessage,
  composedCallerGuidance,
} from "./analysisErrorPresentation.js";

export const analysisErrorWithCleanupFailure = (
  primary: AnalysisError,
  cleanup: AnalysisError,
  operation = "close_binary",
  {
    cleanupPresentation = cleanup,
    cause,
  }: {
    readonly cleanupPresentation?: AnalysisError;
    readonly cause?: AggregateError | undefined;
  } = {},
): AnalysisError =>
  new ProviderAdapterError(
    cleanupPresentation instanceof ProviderAdapterError
      ? cleanupPresentation.providerId
      : "rea",
    operation,
    {
      cleanupPrimary: primary,
      cause:
        cause ??
        new AggregateError(
          [primary, cleanup],
          "Analysis failed and cleanup remains incomplete.",
          { cause: primary },
        ),
      ...composedCallerGuidance({
        message: primary,
        remediation: cleanupPresentation,
      }),
      ...(primary.capturedOutput === undefined
        ? {}
        : { capturedOutput: primary.capturedOutput }),
      ...(primary.partialObservation === undefined
        ? {}
        : { partialObservation: primary.partialObservation }),
      cleanup: {
        reason:
          cleanupPresentation.cleanup?.reason ??
          analysisErrorUserMessage(cleanupPresentation, "invocation"),
        resources: [
          ...new Set([
            ...(primary.cleanupIncomplete ? primary.cleanupResources : []),
            ...cleanup.cleanupResources,
          ]),
        ],
      },
      ...childFailureDiagnostics({
        primary_error: {
          error: primary,
          omitRecovery: true,
          ...(primary.capturedOutput === undefined
            ? {}
            : { capturedOutput: "omit" as const }),
        },
        cleanup_error: { error: cleanupPresentation },
      }),
    },
  );

export function analysisErrorWithCleanupDependencies<
  Failure extends AnalysisError,
>(
  primary: AnalysisError,
  cleanup: AnalysisError,
  operation: string,
  compose: (primary: AnalysisError, cleanup: AnalysisError) => Failure,
): Failure;
export function analysisErrorWithCleanupDependencies(
  primary: AnalysisError,
  cleanup: AnalysisError,
  operation?: string,
  compose?: (primary: AnalysisError, cleanup: AnalysisError) => AnalysisError,
): AnalysisError;
export function analysisErrorWithCleanupDependencies(
  primary: AnalysisError,
  cleanup: AnalysisError,
  operation = "close_binary",
  compose?: (primary: AnalysisError, cleanup: AnalysisError) => AnalysisError,
): AnalysisError {
  const failure =
    compose?.(primary, cleanup) ??
    analysisErrorWithCleanupFailure(primary, cleanup, operation);
  return failure === cleanup || failure === primary
    ? failure
    : failure.bindCleanupDependencies([primary, cleanup]);
}

export const analysisErrorWithCloseRejection = (
  primary: AnalysisError,
  rejection: AnalysisError,
  operation = "close_binary",
  cause?: AggregateError,
): AnalysisError => {
  const failure = analysisErrorWithCleanupFailure(
    primary,
    rejection,
    operation,
    { cause },
  );
  return rejection.cleanupIncomplete
    ? failure.bindCleanupDependencies([primary, rejection])
    : failure;
};

export const analysisErrorWithCloseRejections = (
  first: AnalysisError,
  second: AnalysisError,
  operation = "close_binary",
): AnalysisError =>
  first.cleanupIncomplete
    ? analysisErrorWithCloseRejection(first, second, operation)
    : analysisErrorWithCleanupFailure(first, second, operation);

export const providerCleanupErrorFromFailures = (
  providerId: string,
  failures: readonly AnalysisError[],
  diagnostics: string | Readonly<Record<string, JsonValue>>,
  options: {
    readonly operation: string;
    readonly causes?: readonly unknown[];
    readonly message?: string;
    readonly remediationAction?: string;
  },
): ProviderCleanupError =>
  new ProviderCleanupError(
    providerId,
    [...new Set(failures.flatMap((failure) => failure.cleanupResources))],
    typeof diagnostics === "string" ? { reason: diagnostics } : diagnostics,
    {
      operation: options.operation,
      cause: new AggregateError(options.causes ?? failures, options.message),
      ...(options.remediationAction === undefined
        ? {}
        : { remediationAction: options.remediationAction }),
    },
  ).bindCleanupDependencies(failures);

export const providerCleanupErrorFromCloseRejections = (
  providerId: string,
  rejections: readonly {
    readonly cause: unknown;
    readonly cleanupOwner?: AnalysisError | undefined;
    readonly unconfirmedResources?: readonly string[];
  }[],
  diagnostics: Readonly<Record<string, JsonValue>>,
  options: {
    readonly operation: string;
    readonly message: string;
    readonly remediationAction?: string;
    readonly invocationDiagnostics?: AnalysisErrorOptions["invocationDiagnostics"];
  },
): ProviderCleanupError => {
  const owners = rejections.flatMap(({ cleanupOwner }) =>
    cleanupOwner === undefined ? [] : [cleanupOwner],
  );
  const resources = () => [
    ...new Set(
      rejections.flatMap(({ cleanupOwner, unconfirmedResources }) => {
        if (cleanupOwner === undefined) return unconfirmedResources ?? [];
        return cleanupOwner.cleanupIncomplete
          ? cleanupOwner.cleanupResources
          : [];
      }),
    ),
  ];
  const aggregate = new ProviderCleanupError(
    providerId,
    resources(),
    diagnostics,
    {
      operation: options.operation,
      ...(options.invocationDiagnostics === undefined
        ? {}
        : { invocationDiagnostics: options.invocationDiagnostics }),
      cause: new AggregateError(
        rejections.map(({ cause }) => cause),
        options.message,
      ),
      ...(options.remediationAction === undefined
        ? {}
        : { remediationAction: options.remediationAction }),
    },
  );
  if (owners.length === rejections.length)
    return aggregate.bindCleanupDependencies(owners);
  if (owners.length > 0)
    aggregate.bindCleanupResourceOwner({
      get cleanupResources() {
        return resources();
      },
    });
  return aggregate;
};

export const withInheritedCleanupOwnership = <Failure extends AnalysisError>(
  failure: Failure,
  ...owners: [AnalysisError, ...AnalysisError[]]
): Failure =>
  owners.some((owner) => owner.cleanupIncomplete)
    ? failure.bindCleanupDependencies(owners)
    : failure;

export const withProjectedCleanupResources = <Failure extends AnalysisError>(
  failure: Failure,
  owner: AnalysisError,
  projection: Pick<AnalysisError, "cleanupResources">,
): Failure => failure.bindCleanupDependencies([owner], projection);

export const withDelegatedCleanupOwner = <Failure extends AnalysisError>(
  failure: Failure,
  owner: AnalysisError,
): Failure =>
  failure.bindCleanupDependencies([owner]).bindCleanupResourceOwner(owner);

export const withSecondaryCleanupFailure = <Failure extends AnalysisError>(
  primary: Failure,
  cleanup: AnalysisError,
): Failure =>
  primary.retainSecondaryFailure(cleanup).bindCleanupDependencies([cleanup]);
