import { ProviderInspectionScope } from "../../ports/ProviderInspectionScope.js";
import {
  ArtifactResourceScope,
  ArtifactReaderFailure,
  bindArtifactFileCleanup,
} from "../../resources/index.js";
import { SharedStartupAttempt } from "../../process/SharedStartupAttempt.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import {
  analysisProviderIdSchema,
  analysisProviderSelectorSchema,
  type AnalysisProviderSelector,
} from "../../domain/providerSelection.js";
import type { AnalysisProfileCommitment } from "../../domain/analysisProfile.js";
import type { ProviderReleaseVerification } from "../../domain/providerReleaseVerification.js";
import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import {
  AnalysisCancelledError,
  isAborted,
  cancelledBy,
  carriedReason,
  AnalysisTargetFailureError,
  targetFailureOfKind,
} from "../../domain/analysisErrorCore.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisCleanupRelease } from "../../domain/analysisCleanupRelease.js";
import {
  ProviderSelectionError,
  type ProviderSelectionErrorOptions,
  type ProviderSelectionFailureReason,
  type ProviderSelectionRejection,
} from "../../domain/providerSelectionError.js";
import {
  jsonObjectSchema,
  jsonValueSchema,
  type JsonValue,
} from "../../domain/jsonValue.js";
import { err, ok, type Result } from "../../domain/result.js";
import type {
  AnalysisProviderCandidate,
  AnalysisProviderBoundClientFactory,
  AnalysisProviderInspectionOptions,
  AnalysisProviderReadinessSnapshot,
  CapabilityDescriptor,
  ProviderAvailability,
  ProviderIdentity,
  ProviderTargetSupport,
  RetainedResourceScope,
} from "../../ports/AnalysisProvider.js";
import {
  evaluateAnalysisProviderCandidate,
  type AnalysisProviderCandidateEvaluation,
} from "./AnalysisProviderEvaluation.js";
import { withCandidateRejections } from "./AnalysisProviderCandidateDiagnostics.js";
import { compareUnicodeCodePoints } from "../../domain/unicodeCodePointOrder.js";
import { ownedProcessPrerequisiteAvailability } from "../../providers/ownedProcessAvailability.js";
import { targetFailureRecovery } from "../../domain/targetFailure.js";

export type AnalysisProviderSelectionSource =
  | "request"
  | "environment"
  | "auto-single-candidate";

export interface AnalysisProviderCandidateStatus {
  readonly provider: ProviderIdentity;
  readonly availability:
    | ProviderAvailability
    | {
        readonly status: "unknown";
        readonly code: null;
        readonly reason: string;
        readonly diagnostics: Readonly<Record<string, JsonValue>>;
      };
  readonly targetSupport:
    | ProviderTargetSupport
    | {
        readonly status: "unknown";
        readonly code: null;
        readonly reason: string;
        readonly diagnostics: Readonly<Record<string, JsonValue>>;
      };
  readonly selected: boolean;
  readonly capabilities: readonly CapabilityDescriptor[];
  readonly selectionSource: AnalysisProviderSelectionSource | null;
  readonly rejections: readonly ProviderSelectionRejection[];
}

export interface AnalysisProviderBinding {
  readonly provider: AnalysisProviderCandidate;
  readonly identity: ProviderIdentity & { readonly version: string };
  readonly selectionSource: AnalysisProviderSelectionSource;
  readonly profile: AnalysisProfileCommitment;
  readonly releaseVerification?: ProviderReleaseVerification;

  readonly refreshAfterRetirement?: true;
  readonly createClient?: AnalysisProviderBoundClientFactory;
  readonly capabilities: readonly CapabilityDescriptor[];
}

export interface AnalysisProviderSelection {
  readonly requestedProviderId: string;
  readonly binding: AnalysisProviderBinding | null;
  readonly candidates: readonly AnalysisProviderCandidateStatus[];
}

interface TargetSelectionContext {
  readonly target: BinaryTarget;
  readonly baseline: readonly AnalysisProviderCandidateStatus[];
  readonly signal: AbortSignal;
  readonly scope: ProviderInspectionScope;
}

type SelectionResult = Result<AnalysisProviderSelection, AnalysisError>;

export class AnalysisProviderRegistry {
  readonly #providers: readonly AnalysisProviderCandidate[];
  readonly #byId: ReadonlyMap<string, AnalysisProviderCandidate>;
  readonly #declaredOperations: readonly string[];
  readonly #defaultSelector: AnalysisProviderSelector;

  readonly #selections = new Set<SharedStartupAttempt<SelectionResult>>();
  readonly #discoveries = new Set<
    SharedStartupAttempt<
      Result<readonly AnalysisProviderCandidateStatus[], AnalysisError>
    >
  >();
  readonly #selectionCleanup = new Set<AnalysisError>();
  readonly #candidateCleanup = new Map<
    AnalysisProviderCandidate,
    AnalysisCleanupRelease
  >();
  readonly #profileResources = new ArtifactResourceScope();
  readonly #profileOwner = this.#profileResources.forCloseOwners();
  #closing: Promise<Result<null, AnalysisError>> | undefined;

  constructor(
    providers: readonly AnalysisProviderCandidate[],
    defaultSelector: AnalysisProviderSelector = "auto",
    private readonly canInspectWithoutDeepProvider?: (
      target: BinaryTarget,
    ) => boolean,
  ) {
    this.#defaultSelector =
      analysisProviderSelectorSchema.parse(defaultSelector);
    const byId = new Map<string, AnalysisProviderCandidate>();
    const declaredOperations = new Set<string>();
    for (const provider of providers) {
      const identity = provider.identity();
      if (!analysisProviderIdSchema.safeParse(identity.id).success)
        throw new TypeError(`Invalid analysis provider ID: ${identity.id}`);
      if (byId.has(identity.id))
        throw new TypeError(`Duplicate analysis provider ID: ${identity.id}`);
      const providerOperations = new Set<string>();
      for (const capability of provider.capabilities()) {
        if (
          capability.provider.id !== identity.id ||
          capability.provider.name !== identity.name ||
          capability.provider.version !== identity.version
        )
          throw new TypeError(
            `Provider ${identity.id} published mismatched capability provenance for ${capability.operation}`,
          );
        if (providerOperations.has(capability.operation))
          throw new TypeError(
            `Provider ${identity.id} declares operation ${capability.operation} more than once`,
          );
        providerOperations.add(capability.operation);
        declaredOperations.add(capability.operation);
      }
      byId.set(identity.id, provider);
    }
    this.#providers = Object.freeze(
      [...providers].sort((left, right) =>
        compareUnicodeCodePoints(left.identity().id, right.identity().id),
      ),
    );
    this.#byId = byId;
    this.#declaredOperations = Object.freeze(
      [...declaredOperations].sort((left, right) =>
        compareUnicodeCodePoints(left, right),
      ),
    );
  }

  defaultSelector(): AnalysisProviderSelector {
    return this.#defaultSelector;
  }

  identities(): readonly ProviderIdentity[] {
    return this.#providers.map((provider) =>
      structuredClone(provider.identity()),
    );
  }

  hasPendingOwnedResources(): boolean {
    return (
      this.#selections.size > 0 ||
      this.#discoveries.size > 0 ||
      this.#profileResources.hasPending ||
      [...this.#selectionCleanup].some((error) => error.cleanupIncomplete) ||
      this.#providers.some(
        (provider) => provider.hasPendingOwnedResources?.() === true,
      )
    );
  }

  async #settleClosing(): Promise<Result<null, AnalysisError>> {
    while (this.#closing !== undefined) {
      const closed = await this.#closing;
      if (!closed.ok) return closed;
    }
    return ok(null);
  }

  closeOwnedResources(): Promise<Result<null, AnalysisError>> {
    this.#closing ??= Promise.resolve()
      .then(() => this.#closeOwnedResources())
      .finally(() => {
        this.#closing = undefined;
      });
    return this.#closing;
  }

  async #closeOwnedResources(): Promise<Result<null, AnalysisError>> {
    const selections = [...this.#selections];
    const discoveries = [...this.#discoveries];
    for (const discovery of discoveries) discovery.close();
    for (const selection of selections) selection.close();
    await Promise.allSettled([
      ...discoveries.map((discovery) => discovery.promise),
      ...selections.map((selection) => selection.promise),
    ]);
    const failures: AnalysisError[] = [];
    try {
      await this.#profileResources.retryCleanup();
    } catch (cause: unknown) {
      const cleanup = ArtifactReaderFailure.cleanupObservation(
        cause,
        "provider profile files",
      );
      const failure = new ProviderCleanupError(
        "rea",
        cleanup.resources,
        { reason: cleanup.reason },
        { cause },
      );
      bindArtifactFileCleanup(cause, failure);
      failures.push(failure);
    }
    for (const provider of this.#providers) {
      if (provider.closeOwnedResources === undefined) continue;
      let result: Result<null, unknown>;
      try {
        result = await provider.closeOwnedResources();
      } catch (cause: unknown) {
        result = err(cause);
      }
      if (result.ok) {
        this.#candidateCleanup.get(provider)?.confirm();
        this.#candidateCleanup.delete(provider);
      } else {
        const failure =
          result.error instanceof AnalysisError &&
          result.error.cleanupIncomplete
            ? result.error
            : new ProviderCleanupError(
                provider.identity().id,
                ["provider-owned resources"],
                {
                  reason: "provider resource close did not confirm completion",
                },
                {
                  cause: result.error,
                  cleanupPrimary:
                    result.error instanceof AnalysisError
                      ? result.error
                      : undefined,
                },
              );
        failures.push(failure);
        const release =
          this.#candidateCleanup.get(provider) ?? new AnalysisCleanupRelease();
        release.bind(failure);
        this.#candidateCleanup.set(provider, release);
        this.#selectionCleanup.add(failure);
      }
    }
    for (const failure of this.#selectionCleanup) {
      if (failure.cleanupIncomplete) failures.push(failure);
      else this.#selectionCleanup.delete(failure);
    }
    const distinct = [...new Set(failures)];
    if (distinct.length === 0) return ok(null);
    if (distinct.length === 1) return err(distinct[0]!);
    const failure = new ProviderCleanupError(
      "rea",
      [...new Set(distinct.flatMap((failure) => failure.cleanupResources))],
      { reason: distinct.map((failure) => failure.message).join("; ") },
      { cause: new AggregateError(distinct) },
    );
    if (distinct.every((failure) => failure.cleanupIncomplete))
      failure.bindCleanupDependencies(distinct);
    return err(failure);
  }

  declaredOperations(): readonly string[] {
    return [...this.#declaredOperations];
  }

  async candidates(
    target?: BinaryTarget,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<readonly AnalysisProviderCandidateStatus[]> {
    if (options.signal?.aborted)
      throw cancelledBy("binary_session", options.signal);
    if (this.#closing !== undefined)
      return this.#providers.map((provider) => ({
        provider: structuredClone(provider.identity()),
        availability: {
          status: "unknown" as const,
          code: null,
          reason:
            "Provider ownership finalization is in progress; readiness has not been re-observed.",
          diagnostics: { finalization: "in_progress" },
        },
        targetSupport:
          target === undefined
            ? {
                status: "unknown" as const,
                code: null,
                reason: "No target is open.",
                diagnostics: {},
              }
            : {
                status: "unknown" as const,
                code: null,
                reason:
                  "Target support has not been re-observed during provider finalization.",
                diagnostics: {},
              },
        selected: false,
        capabilities: provider
          .capabilities()
          .map((capability) => structuredClone(capability)),
        selectionSource: null,
        rejections: [],
      }));
    const scope = new ProviderInspectionScope();
    const discovery = new SharedStartupAttempt<
      Result<readonly AnalysisProviderCandidateStatus[], AnalysisError>
    >(
      (signal) =>
        Promise.resolve().then(() =>
          this.#discoverCandidates(target, {
            signal,
            scope,
            resourceScope: this.#profileOwner,
            operation: "binary_session",
          }),
        ),
      options.signal,
    );
    this.#discoveries.add(discovery);
    try {
      const result = await discovery.promise;
      if (!result.ok) throw result.error;
      if (discovery.signal.aborted)
        throw cancelledBy("binary_session", discovery.signal, {
          diagnostics: {
            readiness_candidates: jsonValueSchema.parse(result.value),
          },
        });
      return result.value;
    } finally {
      scope.close();
      this.#discoveries.delete(discovery);
    }
  }

  async #discoverCandidates(
    target: BinaryTarget | undefined,
    context: {
      readonly signal: AbortSignal;
      readonly scope: ProviderInspectionScope;
      readonly resourceScope: RetainedResourceScope;
      readonly operation: "binary_session" | "open_binary";
    },
  ): Promise<
    Result<readonly AnalysisProviderCandidateStatus[], AnalysisError>
  > {
    const { signal, operation } = context;
    if (signal.aborted) return err(cancelledBy(operation, signal));
    const results = await Promise.allSettled(
      this.#providers.map((provider) =>
        candidateStatus(provider, target, context),
      ),
    );
    const statuses: AnalysisProviderCandidateStatus[] = [];
    const failures: {
      readonly providerId: string;
      readonly error: AnalysisError;
    }[] = [];
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled") statuses.push(result.value);
      else
        failures.push({
          providerId: this.#providers[index]!.identity().id,
          error:
            result.reason instanceof AnalysisError
              ? result.reason
              : new ProviderAdapterError(
                  this.#providers[index]!.identity().id,
                  operation,
                  { cause: result.reason },
                ),
        });
    }
    for (const { error } of failures)
      if (error.cleanupIncomplete) this.#selectionCleanup.add(error);
    if (failures.length > 0)
      return err(
        providerInspectionFailure(
          failures,
          { operation, candidates: statuses },
          signal,
        ),
      );
    return ok(statuses);
  }

  async select(
    target: BinaryTarget,
    requestedSelector?: AnalysisProviderSelector,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<SelectionResult> {
    if (isAborted(options.signal))
      return err(cancelledBy("open_binary", options.signal));
    if (this.#closing !== undefined) {
      const settled = await this.#settleClosing();
      if (!settled.ok) return settled;
    }
    for (const failure of this.#selectionCleanup)
      if (!failure.cleanupIncomplete) this.#selectionCleanup.delete(failure);
    if (
      [...this.#selectionCleanup].some((failure) => failure.cleanupIncomplete)
    ) {
      if (this.#selections.size > 0 || this.#discoveries.size > 0)
        return err(
          [...this.#selectionCleanup].find(
            (failure) => failure.cleanupIncomplete,
          )!,
        );
      const closed = await this.closeOwnedResources();
      if (!closed.ok) return closed;
    }
    if (isAborted(options.signal))
      return err(cancelledBy("open_binary", options.signal));
    if (this.#closing !== undefined) {
      const admitted = await this.#settleClosing();
      if (!admitted.ok) return admitted;
      if (isAborted(options.signal))
        return err(cancelledBy("open_binary", options.signal));
    }
    const selection = new SharedStartupAttempt<SelectionResult>(
      (signal) =>
        Promise.resolve().then(() =>
          this.#selectTarget(target, requestedSelector, signal),
        ),
      options.signal,
    );
    this.#selections.add(selection);
    void selection.promise.then(
      (result) => {
        this.#selections.delete(selection);
        if (!result.ok && result.error.cleanupIncomplete)
          this.#selectionCleanup.add(result.error);
      },
      () => {
        this.#selections.delete(selection);
      },
    );
    const waited = await selection.wait(options.signal);
    if (waited.status !== "cancelled") {
      if (!waited.value.ok) return waited.value;
      if (!selection.signal.aborted) return waited.value;
      return err(cancelledBy("open_binary", selection.signal));
    }
    return err(cancelledBy("open_binary", carriedReason(waited.reason)));
  }

  async #selectTarget(
    target: BinaryTarget,
    requestedSelector: AnalysisProviderSelector | undefined,
    signal: AbortSignal,
  ): Promise<SelectionResult> {
    const scope = new ProviderInspectionScope();
    try {
      if (isAborted(signal)) return err(cancelledBy("open_binary", signal));
      const discovery = await this.#discoverCandidates(target, {
        signal,
        scope,
        resourceScope: this.#profileOwner,
        operation: "open_binary",
      });
      if (!discovery.ok) return discovery;
      const baseline = discovery.value;
      const parsedRequest =
        requestedSelector === undefined
          ? undefined
          : analysisProviderSelectorSchema.safeParse(requestedSelector);
      if (parsedRequest !== undefined && !parsedRequest.success)
        return err(
          selectionError(
            "invalid_options",
            typeof requestedSelector === "string"
              ? requestedSelector
              : "<invalid>",
            baseline,
          ),
        );
      const request = parsedRequest?.data;
      const selector = request ?? this.#defaultSelector;
      if (isAborted(signal)) return err(cancelledBy("open_binary", signal));
      if (selector === "auto" && this.canInspectWithoutDeepProvider?.(target))
        return ok({
          requestedProviderId: selector,
          binding: null,
          candidates: baseline,
        });
      if (
        request === undefined &&
        this.#byId.has(selector) &&
        baseline.length > 0 &&
        baseline.every(
          ({ targetSupport }) => targetSupport.status === "unsupported",
        )
      )
        return ok({
          requestedProviderId: selector,
          binding: null,
          candidates: baseline,
        });
      if (selector !== "auto")
        return await this.#selectConcrete(
          {
            target,
            baseline,
            signal: signal,
            scope,
          },
          selector,
          request === undefined ? "environment" : "request",
        );
      return await this.#selectAutomatically({
        target,
        baseline,
        signal: signal,
        scope,
      });
    } finally {
      scope.close();
    }
  }

  unboundOperationError(
    operation: string,
    selection: AnalysisProviderSelection,
  ): ProviderSelectionError {
    const reason: ProviderSelectionFailureReason =
      selection.candidates.length > 0 &&
      selection.candidates.every(
        ({ targetSupport }) => targetSupport.status === "unsupported",
      )
        ? "target_unsupported"
        : "provider_unavailable";
    return selectionError(
      reason,
      selection.requestedProviderId,
      selection.candidates,
      {
        operation,
      },
    );
  }

  async #selectConcrete(
    context: TargetSelectionContext,
    providerId: string,
    source: AnalysisProviderBinding["selectionSource"],
  ): Promise<Result<AnalysisProviderSelection, AnalysisError>> {
    const { baseline, signal, target, scope } = context;
    const provider = this.#byId.get(providerId);
    if (provider === undefined)
      return err(selectionError("unknown_provider", providerId, baseline));
    const initial = baseline.find(
      ({ provider: identity }) => identity.id === providerId,
    );
    if (initial === undefined)
      throw new TypeError(
        "Registered provider is absent from discovery output",
      );
    if (initial.targetSupport.status === "unsupported")
      return err(selectionError("target_unsupported", providerId, baseline));
    if (initial.availability.status === "unavailable")
      return err(selectionError("provider_unavailable", providerId, baseline));
    if (initial.targetSupport.status === "unknown")
      return err(selectionError("provider_unavailable", providerId, baseline));
    const evaluation = await evaluateAnalysisProviderCandidate(
      provider,
      initial,
      target,
      { signal, resourceScope: this.#profileOwner, scope },
    );
    if (!evaluation.ok) return evaluation;
    const evaluated = evaluation.value;
    const statuses = replaceCandidate(
      baseline,
      withCandidateRejections(evaluated.status),
    );
    const refusal = evaluated.profileError;
    if (
      refusal instanceof AnalysisTargetFailureError &&
      targetFailureOfKind(refusal, "unsupported", "unrecognized") !==
        undefined &&
      !refusal.cleanupIncomplete
    )
      return err(
        selectionError("target_unsupported", providerId, statuses, {
          refusal: {
            userMessage: refusal.message,
            remediationAction: targetFailureRecovery(
              refusal.operation,
              refusal.failure,
              refusal.related,
            ),
            capturedOutput: refusal.capturedOutput,
            diagnostics: refusal.diagnostics,
            partialObservation: refusal.partialObservation,
            cause: refusal,
          },
        }),
      );
    if (refusal !== undefined) return err(refusal);
    if (evaluated.profile === undefined)
      return err(selectionError("provider_unavailable", providerId, statuses));
    return ok(
      selectedResult(
        providerId,
        source,
        {
          ...evaluated,
          profile: evaluated.profile,
        },
        statuses,
      ),
    );
  }

  async #selectAutomatically(
    context: TargetSelectionContext,
  ): Promise<Result<AnalysisProviderSelection, AnalysisError>> {
    const { baseline, signal, target, scope } = context;
    const results = await Promise.all(
      this.#providers.map(
        async (
          provider,
        ): Promise<
          Result<AnalysisProviderCandidateEvaluation, AnalysisCancelledError>
        > => {
          const status = baseline.find(
            ({ provider: identity }) => identity.id === provider.identity().id,
          );
          if (status === undefined)
            throw new TypeError(
              "Registered provider is absent from discovery output",
            );
          return !provider.requiresExplicitSelection &&
            availableForTarget(status)
            ? evaluateAnalysisProviderCandidate(provider, status, target, {
                signal,
                resourceScope: this.#profileOwner,
                scope,
              })
            : ok({
                candidate: provider,
                status,
              } satisfies AnalysisProviderCandidateEvaluation);
        },
      ),
    );
    const evaluations = results.flatMap((result) =>
      result.ok ? [result.value] : [],
    );
    const failures = results.flatMap((result, index) => {
      const error = result.ok ? result.value.profileError : result.error;
      return error === undefined
        ? []
        : [{ providerId: this.#providers[index]!.identity().id, error }];
    });
    if (
      results.some((result) => !result.ok) ||
      failures.some(({ error }) => error.cleanupIncomplete) ||
      isAborted(signal)
    )
      return err(
        providerInspectionFailure(
          failures,
          { operation: "resolve_analysis_profile" },
          signal,
        ),
      );
    const statuses = evaluations.map(({ status }) =>
      withCandidateRejections(status),
    );
    const usable = evaluations.filter(
      (
        evaluation,
      ): evaluation is AnalysisProviderCandidateEvaluation & {
        readonly profile: AnalysisProfileCommitment;
      } => evaluation.profile !== undefined,
    );
    if (usable.length === 0)
      return ok({
        requestedProviderId: "auto",
        binding: null,
        candidates: statuses,
      });
    if (usable.length > 1)
      return err(
        selectionError(
          "ambiguous",
          "auto",
          usable.map(({ status }) => status),
          { rejectionCandidates: statuses },
        ),
      );
    const selected = usable[0];
    if (selected === undefined)
      throw new TypeError("Usable provider selection disappeared");
    return ok(
      selectedResult("auto", "auto-single-candidate", selected, statuses),
    );
  }
}

const candidateStatus = async (
  provider: AnalysisProviderCandidate,
  target: BinaryTarget | undefined,
  context: {
    readonly signal: AbortSignal;
    readonly scope: ProviderInspectionScope;
    readonly resourceScope: RetainedResourceScope;
    readonly operation: "binary_session" | "open_binary";
  },
): Promise<AnalysisProviderCandidateStatus> => {
  const { signal, scope, resourceScope, operation } = context;
  if (signal.aborted) throw cancelledBy(operation, signal);
  let readiness: AnalysisProviderReadinessSnapshot;
  try {
    readiness =
      provider.inspectReadinessSnapshot === undefined
        ? {
            availability: await provider.inspectAvailability({
              signal,
              scope,
              resourceScope,
            }),
            capabilities: provider.capabilities(),
          }
        : await provider.inspectReadinessSnapshot({
            signal,
            scope,
            resourceScope,
          });
  } catch (cause: unknown) {
    const availability =
      operation === "binary_session"
        ? ownedProcessPrerequisiteAvailability(cause)
        : undefined;
    if (availability === undefined) throw cause;
    readiness = { availability, capabilities: provider.capabilities() };
  }
  return await projectCandidateStatus(provider, target, readiness, {
    signal,
    scope,
    resourceScope,
  });
};

const projectCandidateStatus = async (
  provider: AnalysisProviderCandidate,
  target: BinaryTarget | undefined,
  readiness: {
    readonly availability: AnalysisProviderCandidateStatus["availability"];
    readonly capabilities: readonly CapabilityDescriptor[];
  },
  options: AnalysisProviderInspectionOptions,
): Promise<AnalysisProviderCandidateStatus> => {
  return withCandidateRejections({
    provider: structuredClone(provider.identity()),
    availability: cloneCandidateObservation(readiness.availability),
    targetSupport:
      target === undefined
        ? {
            status: "unknown",
            code: null,
            reason: "No target is open.",
            diagnostics: {},
          }
        : cloneCandidateObservation(
            await inspectCandidateTarget(provider, target, options),
          ),
    selected: false,
    capabilities: readiness.capabilities.map((capability) =>
      structuredClone(capability),
    ),
    selectionSource: null,
    rejections: [],
  });
};

const inspectCandidateTarget = async (
  provider: AnalysisProviderCandidate,
  target: BinaryTarget,
  options: AnalysisProviderInspectionOptions,
): Promise<ProviderTargetSupport> => {
  const support = await (provider.inspectTargetSupportWithOptions?.(
    target,
    options,
  ) ?? provider.inspectTargetSupport(target));
  if (
    support.status !== "supported" ||
    target.functionBounds === undefined ||
    provider.acceptsFunctionBounds === true
  )
    return support;
  return {
    status: "unsupported",
    code: "function_bounds_unsupported",
    reason: `${provider.identity().name} cannot take caller-supplied function bounds. Omit function_bounds_path to let it find functions itself.`,
    diagnostics: support.diagnostics,
  };
};

const selectedResult = (
  requestedProviderId: string,
  source: AnalysisProviderSelectionSource,
  evaluated: AnalysisProviderCandidateEvaluation & {
    readonly profile: AnalysisProfileCommitment;
    readonly createClient?: AnalysisProviderBoundClientFactory;
  },
  statuses: readonly AnalysisProviderCandidateStatus[],
): AnalysisProviderSelection => {
  const identity = evaluated.profile.provider;
  const capabilities = evaluated.status.capabilities.map((capability) => ({
    ...capability,
    provider: structuredClone(identity),
  }));
  const selectedStatus = withCandidateRejections({
    ...evaluated.status,
    provider: structuredClone(identity),
    selected: true,
    capabilities,
    selectionSource: source,
  });
  return {
    requestedProviderId,
    binding: {
      provider: evaluated.candidate,
      identity: structuredClone(identity),
      selectionSource: source,
      profile: structuredClone(evaluated.profile),
      ...(evaluated.releaseVerification === undefined
        ? {}
        : {
            releaseVerification: structuredClone(evaluated.releaseVerification),
          }),

      ...(evaluated.refreshAfterRetirement === undefined
        ? {}
        : { refreshAfterRetirement: evaluated.refreshAfterRetirement }),
      ...(evaluated.createClient === undefined
        ? {}
        : { createClient: evaluated.createClient }),
      capabilities,
    },
    candidates: replaceCandidate(statuses, selectedStatus),
  };
};

const replaceCandidate = (
  statuses: readonly AnalysisProviderCandidateStatus[],
  replacement: AnalysisProviderCandidateStatus,
): readonly AnalysisProviderCandidateStatus[] =>
  statuses.map((status) =>
    status.provider.id === replacement.provider.id ? replacement : status,
  );

const availableForTarget = ({
  availability,
  targetSupport,
}: AnalysisProviderCandidateStatus): boolean =>
  availability.status === "available" && targetSupport.status === "supported";

const selectionError = (
  reason: ProviderSelectionFailureReason,
  requestedProviderId: string,
  candidateChoices: readonly AnalysisProviderCandidateStatus[],
  options: {
    readonly operation?: string;
    readonly rejectionCandidates?: readonly AnalysisProviderCandidateStatus[];
    readonly refusal?: Pick<
      ProviderSelectionErrorOptions,
      | "userMessage"
      | "remediationAction"
      | "capturedOutput"
      | "diagnostics"
      | "partialObservation"
      | "cause"
    >;
  } = {},
): ProviderSelectionError =>
  new ProviderSelectionError({
    ...options.refusal,
    operation: options.operation ?? "open_binary",
    reason,
    requestedProviderId,
    candidateIds: candidateChoices.map(({ provider }) => provider.id),
    ...(reason === "target_unsupported"
      ? {
          offeredProviderIds: candidateChoices
            .filter(
              (candidate) =>
                candidate.provider.id !== requestedProviderId &&
                availableForTarget(candidate),
            )
            .map(({ provider }) => provider.id),
        }
      : {}),
    rejections: selectionRejections(
      options.rejectionCandidates ?? candidateChoices,
    ),
  });

const selectionRejections = (
  candidates: readonly AnalysisProviderCandidateStatus[],
): readonly ProviderSelectionRejection[] =>
  candidates.flatMap(({ rejections }) => rejections);

const cloneCandidateObservation = <
  Observation extends
    | AnalysisProviderCandidateStatus["availability"]
    | ProviderTargetSupport,
>(
  observation: Observation,
): Observation => ({
  ...observation,
  diagnostics: jsonObjectSchema.parse(observation.diagnostics),
});

const providerInspectionFailure = (
  failures: readonly {
    readonly providerId: string;
    readonly error: AnalysisError;
  }[],
  context:
    | { readonly operation: "resolve_analysis_profile" }
    | {
        readonly operation: "binary_session" | "open_binary";
        readonly candidates: readonly AnalysisProviderCandidateStatus[];
      },
  signal?: AbortSignal,
): AnalysisError => {
  const primary =
    failures.find(({ error }) => !(error instanceof AnalysisCancelledError)) ??
    failures[0];
  if (primary === undefined)
    return cancelledBy(
      context.operation === "resolve_analysis_profile"
        ? "open_binary"
        : context.operation,
      carriedReason(signal?.reason),
    );
  if (
    failures.length === 1 &&
    (context.operation === "resolve_analysis_profile" ||
      context.candidates.length === 0)
  )
    return primary.error;
  const cleanupFailures = failures
    .filter(({ error }) => error.cleanupIncomplete)
    .map(({ error }) => error);
  const options = {
    diagnostics: {
      [context.operation === "resolve_analysis_profile"
        ? "profile_errors"
        : "readiness_errors"]: failures.map(({ providerId, error }) => ({
        provider_id: providerId,
        error: projectAnalysisError(error),
      })),
      ...(context.operation === "resolve_analysis_profile"
        ? {}
        : { readiness_candidates: jsonValueSchema.parse(context.candidates) }),
    },
    ...(primary.error.capturedOutput === undefined
      ? {}
      : { capturedOutput: primary.error.capturedOutput }),
    ...(primary.error.partialObservation === undefined
      ? {}
      : { partialObservation: primary.error.partialObservation }),
    ...(cleanupFailures.length === 0
      ? {}
      : {
          cleanupPrimary: primary.error,
          cleanup: {
            reason: cleanupFailures.map((error) => error.message).join("; "),
            resources: [
              ...new Set(
                cleanupFailures.flatMap((error) => error.cleanupResources),
              ),
            ],
          },
        }),
  };
  const failure =
    primary.error instanceof AnalysisCancelledError
      ? cancelledBy(
          context.operation === "resolve_analysis_profile"
            ? "open_binary"
            : context.operation,
          carriedReason(primary.error.cause),
          { ...options },
        )
      : new ProviderAdapterError("rea", context.operation, {
          ...options,
          userMessage: projectAnalysisError(primary.error).message,
          cause: new AggregateError(
            failures.map(({ error }) => error),
            "Provider inspections failed",
            { cause: primary.error },
          ),
        });
  return failure.bindCleanupDependencies(cleanupFailures);
};
