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
import {
  decideAutoProviderSelection,
  pendingProviderCandidates,
  type EligibleAnalysisProviderEvaluation,
  type ProviderCandidateEligibility,
  type ProviderSelectionState,
} from "./AutoProviderSelectionPolicy.js";
import { withCandidateRejections } from "./AnalysisProviderCandidateDiagnostics.js";
import { compareUnicodeCodePoints } from "../../domain/unicodeCodePointOrder.js";
import { ownedProcessPrerequisiteAvailability } from "../../providers/ownedProcessAvailability.js";
import { targetFailureRecovery } from "../../domain/targetFailure.js";

/** Where a selected provider's choice came from; never a priority or fallback. */
export type AnalysisProviderSelectionSource =
  | "request"
  | "environment"
  | "auto-single-candidate";

/** Deterministic discovery truth for one configured deep provider. */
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
        /** No target has been parsed, so support has not been evaluated. */
        readonly status: "unknown";
        readonly code: null;
        readonly reason: string;
        readonly diagnostics: Readonly<Record<string, JsonValue>>;
      };
  readonly selected: boolean;
  /**
   * Whether this provider can be selected for the current target. A provider
   * that is merely installed is not eligible until availability, target
   * compatibility, and an identity-matched analysis profile all hold.
   */
  readonly eligibility: ProviderCandidateEligibility;
  readonly capabilities: readonly CapabilityDescriptor[];
  /** How this candidate became selected; null when it was not selected. */
  readonly selectionSource: AnalysisProviderSelectionSource | null;
  /** Stable availability and target-support reasons that excluded this candidate. */
  readonly rejections: readonly ProviderSelectionRejection[];
}

/** One immutable deep-provider binding selected before client startup. */
export interface AnalysisProviderBinding {
  readonly provider: AnalysisProviderCandidate;
  readonly identity: ProviderIdentity & { readonly version: string };
  readonly selectionSource: AnalysisProviderSelectionSource;
  readonly profile: AnalysisProfileCommitment;
  readonly releaseVerification?: ProviderReleaseVerification;

  readonly refreshAfterRetirement?: true;
  readonly createClient?: AnalysisProviderBoundClientFactory;
  /** The provider's capabilities, attributed to its resolved identity. */
  readonly capabilities: readonly CapabilityDescriptor[];
}

/** Complete result used for both a bound and intentionally unbound target. */
export interface AnalysisProviderSelection {
  readonly requestedProviderId: string;
  readonly binding: AnalysisProviderBinding | null;
  /**
   * Deterministic outcome of this selection. Eligible candidates are reported
   * separately per candidate so consumers never re-derive eligibility.
   */
  readonly selectionState: ProviderSelectionState;
  /**
   * Why an unbound selection never evaluated the deep candidates.
   *
   * `auxiliary-inspection` records that an auxiliary provider already covers the
   * target, so REA deliberately skipped deep profile resolution. Those
   * candidates stay `unevaluated`, which is an omission: this selection must not
   * be reported as finding no eligible provider.
   */
  readonly unboundReason?: "auxiliary-inspection";
  readonly candidates: readonly AnalysisProviderCandidateStatus[];
}

interface TargetSelectionContext {
  readonly target: BinaryTarget;
  readonly baseline: readonly AnalysisProviderCandidateStatus[];
  readonly signal: AbortSignal;
  readonly scope: ProviderInspectionScope;
}

type SelectionResult = Result<AnalysisProviderSelection, AnalysisError>;

/**
 * Discover and select overlapping deep providers without starting their clients.
 * Registration order never affects selection or caller-visible output.
 */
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
  /** Each candidate's unconfirmed resource close; its failures read it. */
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

  /** Return the configured default without interpreting it as priority. */
  defaultSelector(): AnalysisProviderSelector {
    return this.#defaultSelector;
  }

  /** List configured candidate identities in canonical provider-ID order. */
  identities(): readonly ProviderIdentity[] {
    return this.#providers.map((provider) =>
      structuredClone(provider.identity()),
    );
  }

  /** Report retained candidate resources without retrying cleanup. */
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

  /** Wait until no close is in progress, including closes that start meanwhile. */
  async #settleClosing(): Promise<Result<null, AnalysisError>> {
    while (this.#closing !== undefined) {
      const closed = await this.#closing;
      if (!closed.ok) return closed;
    }
    return ok(null);
  }

  /** Close candidate-owned resources even when no target client was opened. */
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

  /** List the unique deep-operation declarations without probing candidates. */
  declaredOperations(): readonly string[] {
    return [...this.#declaredOperations];
  }

  /** Discover candidates for status without resolving profiles or starting clients. */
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
        // Readiness was not re-observed, so eligibility is a deliberate
        // omission: the candidate is neither offered nor rejected.
        eligibility: "unevaluated",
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

  /** Select one whole deep-operation family for a parsed target. */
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
      // A retry may release retained owners; never stop another live selection
      // merely because a new caller wants admission.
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
    // Admission must follow the last close synchronously: a close that began
    // while this caller awaited cleanup would not see this selection.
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
          // Nothing was decided against these candidates: REA only established
          // that the target is inspectable without a deep provider, so their
          // discovery-time `unevaluated` eligibility stands unchanged.
          selectionState: "unbound",
          unboundReason: "auxiliary-inspection",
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
          selectionState: "unbound",
          candidates: baseline.map((status) => ({
            ...status,
            // Every candidate already decided against this target, so the
            // omission is a rejection rather than an unevaluated profile.
            eligibility: "ineligible" as const,
          })),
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

  /**
   * Explain why a deep operation is unavailable on an unbound target.
   *
   * A target that is waiting for an explicit provider choice reports the
   * actionable `ambiguous` reason rather than `provider_unavailable`: the
   * configured providers are usable, and the caller must select one.
   */
  unboundOperationError(
    operation: string,
    selection: AnalysisProviderSelection,
    supportsOperation: (hasOperation: (name: string) => boolean) => boolean = (
      hasOperation,
    ) => hasOperation(operation),
  ): ProviderSelectionError {
    const pending = selection.selectionState === "selection_required";
    const choices = pending
      ? pendingProviderCandidates(selection).filter(({ capabilities }) =>
          supportsOperation((name) =>
            capabilities.some(
              (capability) =>
                capability.available && capability.operation === name,
            ),
          ),
        )
      : selection.candidates;
    const reason: ProviderSelectionFailureReason =
      pending && choices.length > 0
        ? "ambiguous"
        : selection.candidates.length > 0 &&
            selection.candidates.every(
              ({ targetSupport }) => targetSupport.status === "unsupported",
            )
          ? "target_unsupported"
          : "provider_unavailable";
    return selectionError(reason, selection.requestedProviderId, choices, {
      operation,
      rejectionCandidates: selection.candidates,
    });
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
    // A selected provider refusing the target is a selection outcome that keeps the
    // refusal's reason, recovery and evidence; unconfirmed cleanup stays with the refusal.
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
        { ...evaluated, profile: evaluated.profile },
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
          return status.availability.status === "available" &&
            status.targetSupport.status === "supported"
            ? evaluateAnalysisProviderCandidate(provider, status, target, {
                signal,
                resourceScope: this.#profileOwner,
                scope,
              })
            : ok({
                candidate: provider,
                // A failed prerequisite already decided this candidate; the
                // profile probe is skipped and the outcome is not an omission.
                status: { ...status, eligibility: "ineligible" },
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
    const decision = decideAutoProviderSelection(evaluations);
    if (decision.state !== "bound")
      return ok({
        requestedProviderId: "auto",
        binding: null,
        selectionState: decision.state,
        candidates: statuses,
      });
    const selected: EligibleAnalysisProviderEvaluation | undefined =
      decision.eligible[0];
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
    // Status reports the gap per provider; execution keeps the prerequisite's owner.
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
    availability: cloneAvailability(readiness.availability),
    targetSupport:
      target === undefined
        ? {
            status: "unknown",
            code: null,
            reason: "No target is open.",
            diagnostics: {},
          }
        : cloneTargetSupport(
            await (provider.inspectTargetSupportWithOptions?.(
              target,
              options,
            ) ?? provider.inspectTargetSupport(target)),
          ),
    selected: false,
    eligibility: "unevaluated",
    capabilities: readiness.capabilities.map((capability) =>
      structuredClone(capability),
    ),
    selectionSource: null,
    rejections: [],
  });
};

const selectedResult = (
  requestedProviderId: string,
  source: AnalysisProviderBinding["selectionSource"],
  evaluated: EligibleAnalysisProviderEvaluation & {
    readonly createClient?: AnalysisProviderBoundClientFactory;
  },
  statuses: readonly AnalysisProviderCandidateStatus[],
): AnalysisProviderSelection => {
  const capabilities = evaluated.status.capabilities;
  const selectedStatus = {
    ...evaluated.status,
    selected: true,
    selectionSource: source,
  } satisfies AnalysisProviderCandidateStatus;
  return {
    requestedProviderId,
    binding: {
      provider: evaluated.candidate,
      identity: structuredClone(evaluated.profile.provider),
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
    selectionState: "bound",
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
    rejections: selectionRejections(
      options.rejectionCandidates ?? candidateChoices,
    ),
  });

const selectionRejections = (
  candidates: readonly AnalysisProviderCandidateStatus[],
): readonly ProviderSelectionRejection[] =>
  candidates.flatMap(({ rejections }) => rejections);

const cloneAvailability = (
  availability: AnalysisProviderCandidateStatus["availability"],
): AnalysisProviderCandidateStatus["availability"] => ({
  ...availability,
  diagnostics: jsonObjectSchema.parse(availability.diagnostics),
});

const cloneTargetSupport = (
  support: ProviderTargetSupport,
): ProviderTargetSupport => ({
  ...support,
  diagnostics: jsonObjectSchema.parse(support.diagnostics),
});

/** Every terminal child remains attributed; cleanup is conjunctive across owners. */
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
  // No child failed, so only the caller's abort ended inspection.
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
