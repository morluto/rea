import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisCapabilityUnavailableError } from "../../domain/analysisErrorCore.js";
import type { Result } from "../../domain/result.js";
import type { CapabilityDescriptor } from "../../ports/AnalysisProvider.js";

interface Failure {
  readonly dispatch: number;
  readonly reason: string;
  readonly remediation?: string;
}

interface ProviderFailure extends Failure {
  readonly operation: string;
}

interface Outcomes<F extends Failure> {
  failure: F | undefined;
  succeeded: number;
}

type RoutedOperation = Pick<
  CapabilityDescriptor,
  "operation" | "provider" | "available"
>;

const publishedRemediation = (error: AnalysisError): string | undefined =>
  error.ownPresentation()?.remediation ??
  ("remediationAction" in error && typeof error.remediationAction === "string"
    ? error.remediationAction
    : undefined);

const runtimeFailureReason = (failure: AnalysisError): string | undefined => {
  if (failure._tag === "AnalysisCapabilityUnavailableError")
    return publishedRemediation(failure) === undefined
      ? (failure.userMessage ?? failure.message)
      : failure.message;
  return failure.providerWide
    ? `${failure._tag}: ${failure.message}`
    : undefined;
};

const inferredUnavailabilityReason = (
  providerId: string,
  failure: Pick<ProviderFailure, "operation" | "reason">,
): string =>
  `Inferred from the ${failure.operation} failure (${failure.reason}). Retry after repairing the provider; a later successful ${providerId} request clears this.`;

export class SessionRuntimeAvailability {
  readonly #operations = new Map<string, Outcomes<Failure>>();
  readonly #providers = new Map<string, Outcomes<ProviderFailure>>();
  #projected: ReadonlyMap<
    string,
    { readonly reason: string; readonly remediation?: string }
  > = new Map();
  #dispatched = 0;

  get entries(): ReadonlyMap<
    string,
    { readonly reason: string; readonly remediation?: string }
  > {
    return this.#projected;
  }

  dispatch(): number {
    this.#dispatched += 1;
    return this.#dispatched;
  }

  observe(
    dispatch: number,
    capability: RoutedOperation,
    route: Iterable<RoutedOperation>,
    result: Result<unknown, AnalysisError>,
  ): boolean {
    const operation = outcomes(this.#operations, capability.operation);
    const provider = outcomes(this.#providers, capability.provider.id);
    if (result.ok) {
      operation.succeeded = Math.max(operation.succeeded, dispatch);
      provider.succeeded = Math.max(provider.succeeded, dispatch);
      const siblingUnavailability =
        typeof result.value === "object" &&
        result.value !== null &&
        "siblingUnavailability" in result.value &&
        result.value.siblingUnavailability instanceof
          AnalysisCapabilityUnavailableError
          ? result.value.siblingUnavailability
          : undefined;
      if (siblingUnavailability !== undefined) {
        this.#observeSiblingUnavailability(
          dispatch,
          capability.operation,
          siblingUnavailability,
        );
      } else if (this.#projected.size === 0) {
        return false;
      }
    } else {
      const reason = runtimeFailureReason(result.error);
      if (reason === undefined) return false;
      const remediation = publishedRemediation(result.error);
      operation.failure = newer(operation.failure, {
        dispatch,
        reason,
        ...(remediation === undefined ? {} : { remediation }),
      });
      if (
        result.error instanceof AnalysisCapabilityUnavailableError &&
        result.error.siblingOperations !== undefined
      ) {
        this.#observeSiblingUnavailability(
          dispatch,
          capability.operation,
          result.error,
        );
      }
      if (result.error.providerWide)
        provider.failure = newer(provider.failure, {
          dispatch,
          reason,
          operation: capability.operation,
          ...(remediation === undefined ? {} : { remediation }),
        });
    }
    return this.#project(route);
  }

  #observeSiblingUnavailability(
    dispatch: number,
    currentOperation: string,
    error: AnalysisCapabilityUnavailableError,
  ): void {
    if (error.siblingOperations === undefined) return;
    for (const sibling of error.siblingOperations) {
      if (sibling !== currentOperation) {
        const siblingOutcomes = outcomes(this.#operations, sibling);
        const activeFailure =
          siblingOutcomes.failure !== undefined &&
          siblingOutcomes.failure.dispatch > siblingOutcomes.succeeded
            ? siblingOutcomes.failure
            : undefined;
        const failure = activeFailure ?? {
          reason:
            error.siblingReasons?.[sibling] ??
            `Provider ${error.providerId} cannot execute ${sibling}: ${error.reason}`,
          ...(error.remediationAction === undefined
            ? {}
            : { remediation: error.remediationAction }),
        };
        siblingOutcomes.failure = newer(siblingOutcomes.failure, {
          ...failure,
          dispatch,
        });
      }
    }
  }

  clear(): boolean {
    this.#operations.clear();
    this.#providers.clear();
    if (this.#projected.size === 0) return false;
    this.#projected = new Map();
    return true;
  }

  #project(route: Iterable<RoutedOperation>): boolean {
    const projected = new Map<
      string,
      { readonly reason: string; readonly remediation?: string }
    >();
    for (const descriptor of route) {
      const observation = this.#unavailableObservation(descriptor);
      if (observation !== undefined)
        projected.set(descriptor.operation, observation);
    }
    const changed =
      projected.size !== this.#projected.size ||
      [...projected].some(([operation, observation]) => {
        const previous = this.#projected.get(operation);
        return (
          previous?.reason !== observation.reason ||
          previous?.remediation !== observation.remediation
        );
      });
    this.#projected = projected;
    return changed;
  }

  #unavailableObservation(
    descriptor: RoutedOperation,
  ): { readonly reason: string; readonly remediation?: string } | undefined {
    const operation = this.#operations.get(descriptor.operation);
    if (
      operation?.failure !== undefined &&
      operation.failure.dispatch > operation.succeeded
    )
      return {
        reason: operation.failure.reason,
        ...(operation.failure.remediation === undefined
          ? {}
          : { remediation: operation.failure.remediation }),
      };
    if (!descriptor.available) return undefined;
    const provider = this.#providers.get(descriptor.provider.id);
    return provider?.failure !== undefined &&
      provider.failure.dispatch > provider.succeeded
      ? {
          reason: inferredUnavailabilityReason(
            descriptor.provider.id,
            provider.failure,
          ),
          ...(provider.failure.remediation === undefined
            ? {}
            : { remediation: provider.failure.remediation }),
        }
      : undefined;
  }
}

const outcomes = <F extends Failure>(
  owners: Map<string, Outcomes<F>>,
  key: string,
): Outcomes<F> => {
  const existing = owners.get(key);
  if (existing !== undefined) return existing;
  const created: Outcomes<F> = { failure: undefined, succeeded: 0 };
  owners.set(key, created);
  return created;
};

const newer = <F extends Failure>(current: F | undefined, next: F): F =>
  current !== undefined && current.dispatch > next.dispatch ? current : next;
