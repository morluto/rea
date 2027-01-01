import {
  AbortedWait,
  waitForAbortable,
} from "../../process/AbortablePromise.js";
import { finalizedResult, runOwned } from "../../providers/runOwned.js";
import {
  bindSessionEvidenceExecution,
  bindFreshNativeExecution,
  carrySessionExecutionProvenance,
  withSessionExecutionProvenance,
  sessionExecutionEvidenceMetadata,
} from "./SessionEvidenceReuse.js";
import { admitCompletedAnalysis } from "../investigation/admitCompletedAnalysis.js";
import { randomUUID } from "node:crypto";
import {
  writeEvidenceBundle,
  evidenceBundleExportReceipt,
} from "../EvidenceBundleFiles.js";
import type { ResetInvestigationReceipt } from "../../domain/investigationLifecycle.js";

import type { SavedAnalysisSnapshot } from "../../domain/savedAnalysisSnapshot.js";

import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import { AnalysisCleanupRelease } from "../../domain/analysisCleanupRelease.js";
import {
  analysisProfilesEqual,
  type AnalysisProfileCommitment,
} from "../../domain/analysisProfile.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  isAborted,
  cancelledBy,
  OwnerCancellation,
} from "../../domain/analysisErrorCore.js";
import {
  AnalysisError,
  primaryAnalysisError,
} from "../../domain/analysisErrorBase.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { err, ok, type Result } from "../../domain/result.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { createAnalysisExecutionEvidence } from "../../domain/analysisObservation.js";
import type {
  AnalysisClient,
  AnalysisExecution,
  CapabilityDescriptor,
  ExecutionOptions,
  AnalysisOperationPort,
  ProviderIdentity,
  AnalysisOperation,
} from "../../ports/AnalysisProvider.js";
import type {
  BinarySessionPort,
  BinaryOpenResult,
  OpenSelectionReceipt,
} from "./BinarySessionPort.js";
import { binaryTargetSummary } from "./BinaryTargetSummary.js";
import {
  SessionProviderRouter,
  type SessionProviderRoute,
} from "./SessionProviderRouter.js";
import {
  routeAllowsSnapshotReplay,
  routeProviderIdentity,
} from "./SessionProviderPolicy.js";
import { InvestigationRecords } from "../investigation/InvestigationRecords.js";
import { recordEvidenceSources } from "../investigation/recordEvidenceSources.js";
import { recoverProviderSourceFailure } from "../investigation/sourcePublicationRecovery.js";
import { BinarySessionRecords } from "./BinarySessionRecords.js";
import {
  binarySessionStatus,
  currentRouteCapability,
  type BinarySessionCleanup,
  type BinarySessionStatusOptions,
} from "./BinarySessionStatus.js";
import { SessionRuntimeAvailability } from "./SessionRuntimeAvailability.js";
import {
  isSnapshotCacheable,
  isSourceEvidenceRetainable,
  oneShotSnapshotReplayRefusal,
  requiresNativeSourceAdmissionBeforeReplay,
  snapshotNotSavedLimitation,
} from "./AnalysisSnapshotCache.js";
import {
  resolveSessionOpen,
  resolveSessionTarget,
  validateResolvedSessionTarget,
  type BinarySessionOpenOptions,
  type ResolvedSessionOpen,
} from "./BinarySessionOpen.js";
import {
  bindExecutionTarget,
  commitExecutionProfile,
  prepareSessionExecution,
  profileForCapability,
} from "./BinarySessionExecution.js";
import {
  retainCloseOutcome,
  type ClosedWithSnapshot,
  type EngineCloseReport,
} from "../../domain/engineCloseReport.js";
import { closeAnalysisClient } from "../../providers/AnalysisClientCleanup.js";
import { bundleExecutableProvenance } from "../../domain/apple/bundleExecutableProvenance.js";
import {
  analysisErrorWithCleanupDependencies,
  analysisErrorWithCloseRejection,
  analysisErrorWithCloseRejections,
} from "../../domain/analysisErrorCleanup.js";
import type { AnalysisCleanupRetry } from "../../domain/analysisErrorRecovery.js";
import { analysisErrorWithCancellation } from "../../domain/analysisErrorCancellation.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import { profilelessNativeDispatchProfile } from "./ProfilelessNativeWorkflowSnapshot.js";
import type { AnalysisSnapshot } from "../../domain/analysisSnapshot.js";
import { ResourceSnapshotMismatchError } from "../../domain/evidenceErrors.js";
import {
  parseBinaryTarget,
  type BinaryTargetResolverOptions,
} from "../BinaryTargetResolver.js";
import { resolveAppBundleResourceRoot } from "../AppBundleExecutable.js";
import type { ResolvedAppBundleResourceRoot } from "../../domain/apple/bundleResourceRoot.js";
import type {
  ActiveBundleResourceSession,
  BundleResourceClientFactory,
} from "./BundleResourceSession.js";
import { invariantViolation } from "../../domain/internalInvariant.js";
import { overwriteExceptOpenTarget } from "./openTargetOverwrite.js";
import {
  admitActiveTargetOperation,
  admitExternalMutation,
  sessionRefusalError,
  type SessionLane,
} from "./sessionAdmission.js";
import {
  deliverSessionLimitations,
  type SessionLimitationDelivery,
} from "./SessionLimitationContext.js";

interface SessionRun {
  readonly client: AnalysisClient;
  readonly route: SessionProviderRoute;
  readonly runId: string;
}

interface SessionBinding extends SessionRun {
  readonly target: BinaryTarget;
  readonly profile: AnalysisProfileCommitment | null;
  readonly profilelessWorkflowProfile?: AnalysisProfileCommitment;
  nativeSourceAdmitted: boolean;
  analysisStart?: AnalysisStartState;
}

export interface AnalysisStartState {
  readonly state: "preparing" | "ready" | "failed";
  readonly providerId: string;
  readonly error?: AnalysisError;
  readonly sessionResetCount?: number;
}

interface CleanupFailureTracker {
  readonly error: AnalysisError | undefined;
  readonly cancellationError: AnalysisError | undefined;
  readonly onFailure: (failure: AnalysisError) => void;
}

const trackCleanupFailures = (
  signal: AbortSignal | undefined,
  operation: string,
): CleanupFailureTracker => {
  let error: AnalysisError | undefined;
  let cleanupFailure: AnalysisError | undefined;
  let cancellation: AnalysisCancelledError | undefined;
  const observed = new Set<AnalysisError>();
  return {
    get error() {
      return error;
    },
    get cancellationError() {
      return cancellation === undefined ? undefined : error;
    },
    onFailure: (failure) => {
      if (
        observed.has(failure) ||
        (failure.cleanupPrimary !== undefined &&
          observed.has(failure.cleanupPrimary))
      )
        return;
      observed.add(failure);
      if (cleanupFailure === undefined) {
        if (isAborted(signal)) cancellation = cancelledBy(operation, signal);
        cleanupFailure = failure;
      } else {
        // Both operands are cleanup observations here. An earlier rejection
        // without a live lifecycle must not disappear when a later owner resolves.
        cleanupFailure = analysisErrorWithCloseRejections(
          cleanupFailure,
          failure,
          operation,
        );
      }
      error =
        cancellation === undefined
          ? cleanupFailure
          : analysisErrorWithCloseRejection(
              cancellation,
              cleanupFailure,
              operation,
            );
    },
  };
};

const unrecordedExecution = (
  result: Result<AnalysisExecution, AnalysisError>,
): Result<AnalysisExecution, AnalysisError> => {
  if (!result.ok || !("evidenceId" in result.value)) return result;
  const observation = { ...result.value };
  delete observation.evidenceId;
  return ok(observation);
};

export class BinarySession
  extends BinarySessionRecords
  implements BinarySessionPort
{
  #active: SessionBinding | undefined;
  #externalMutationCleanupFailure: AnalysisError | undefined;
  #lastCloseCleanupFailure: AnalysisError | undefined;
  #pendingCleanup:
    | {
        readonly run: SessionRun;
        readonly retainDocument: boolean;
        readonly release: AnalysisCleanupRelease;
      }
    | undefined;
  #transition: Promise<void> = Promise.resolve();
  #transitionGeneration = 0;
  #transitionPending = 0;
  /** Process shutdown has begun; later target acquisition must not outlive it. */
  #shutdownStarted = false;
  readonly #calls = new Map<Promise<unknown>, number>();
  readonly #promptCompletionControllers = new Set<AbortController>();
  readonly #sessionLimitations: SessionLimitationDelivery;
  readonly #providerRouter: SessionProviderRouter;
  readonly #bundleResourceFactory: BundleResourceClientFactory | undefined;
  #activeBundleResources: ActiveBundleResourceSession | undefined;
  #pendingBundleResourceCleanup: ActiveBundleResourceSession[] = [];
  readonly #runtimeAvailability = new SessionRuntimeAvailability();
  readonly #availabilityListeners = new Set<() => void | Promise<void>>();

  constructor(
    providerRouter: SessionProviderRouter,
    records: InvestigationRecords = new InvestigationRecords(),
    bundleResourceFactory?: BundleResourceClientFactory,
    sessionLimitations: SessionLimitationDelivery = "inline",
  ) {
    super(records);
    this.#providerRouter = providerRouter;
    this.#bundleResourceFactory = bundleResourceFactory;
    this.#sessionLimitations = sessionLimitations;
  }

  createManagedBinarySession(): BinarySession {
    return new BinarySession(this.#providerRouter.auxiliaryOnly());
  }

  openBundleResources(
    path: string,
    options: Pick<ExecutionOptions, "signal"> = {},
  ): Promise<Result<ResolvedAppBundleResourceRoot, AnalysisError>> {
    return this.#serialize(async (admittedThrough) => {
      const refused = this.#targetAcquisitionRefused(
        "open_bundle_resources",
        options.signal,
      );
      if (refused !== undefined) return refused;
      await this.#drainCalls(admittedThrough);
      if (isAborted(options.signal))
        return err(cancelledBy("open_bundle_resources", options.signal));
      if (this.#externalMutationCleanupFailure?.cleanupIncomplete === true)
        return err(this.#externalMutationCleanupFailure);
      if (this.#bundleResourceFactory === undefined)
        return err(
          new AnalysisCapabilityUnavailableError(
            "bundle-resources",
            "open_bundle_resources",
            "No app resource reader is configured.",
          ),
        );
      const resolved = await resolveAppBundleResourceRoot(path);
      if (!resolved.ok) return resolved;
      if (isAborted(options.signal))
        return err(cancelledBy("open_bundle_resources", options.signal));
      const unreported = this.#refuseUnreportedRelease(
        "open_bundle_resources",
        { active: true },
      );
      if (unreported !== undefined) return err(unreported);
      const cleanup = await this.#retryCleanupBeforeOpen(
        "open_bundle_resources",
        options.signal,
      );
      if (!cleanup.ok) return cleanup;
      const runId = randomUUID();
      let bundleClient: Awaited<
        ReturnType<BundleResourceClientFactory["createClient"]>
      >;
      try {
        bundleClient = await this.#bundleResourceFactory.createClient(
          resolved.value,
        );
      } catch (cause: unknown) {
        return err(
          cause instanceof AnalysisError
            ? cause
            : new ProviderAdapterError(
                "bundle-resources",
                "open_bundle_resources",
                { cause },
              ),
        );
      }
      const candidate: ActiveBundleResourceSession = {
        root: resolved.value,
        client: bundleClient.client,
        capabilities: bundleClient.capabilities,
        runId,
      };
      const started = await candidate.client.execute("health", {}, options);
      if (!started.ok) {
        this.#pendingBundleResourceCleanup.push(candidate);
        const closed = await this.#retryPendingBundleResourceCleanup();
        return err(
          closed.ok
            ? started.error
            : analysisErrorWithCloseRejection(
                started.error,
                closed.error,
                "open_bundle_resources",
              ),
        );
      }
      if (isAborted(options.signal)) {
        const cancelled = cancelledBy("open_bundle_resources", options.signal);
        this.#pendingBundleResourceCleanup.push(candidate);
        const closed = await this.#retryPendingBundleResourceCleanup();
        return err(
          closed.ok
            ? cancelled
            : analysisErrorWithCloseRejection(
                cancelled,
                closed.error,
                "open_bundle_resources",
              ),
        );
      }
      const cleanupFailures = trackCleanupFailures(
        options.signal,
        "open_bundle_resources",
      );
      const closed = await this.#closeActive({}, cleanupFailures.onFailure);
      if (!closed.ok) {
        this.#pendingBundleResourceCleanup.push(candidate);
        const candidateClosed = await this.#retryPendingBundleResourceCleanup(
          undefined,
          cleanupFailures.onFailure,
        );
        const primary = cleanupFailures.error ?? closed.error;
        return err(
          cleanupFailures.error ??
            (candidateClosed.ok
              ? primary
              : analysisErrorWithCloseRejections(
                  primary,
                  candidateClosed.error,
                  "open_bundle_resources",
                )),
        );
      }
      if (isAborted(options.signal)) {
        const cancelled = cancelledBy("open_bundle_resources", options.signal);
        this.#pendingBundleResourceCleanup.push(candidate);
        const candidateClosed = await this.#retryPendingBundleResourceCleanup(
          undefined,
          cleanupFailures.onFailure,
        );
        return err(
          cleanupFailures.error ??
            (candidateClosed.ok
              ? cancelled
              : analysisErrorWithCloseRejection(
                  cancelled,
                  candidateClosed.error,
                  "open_bundle_resources",
                )),
        );
      }
      this.#activeBundleResources = candidate;
      this.resetSnapshotInvalidation();
      return resolved;
    });
  }

  /**
   * Fast-path liveness gate (#1719): short-circuit only when the retained
   * client is genuinely alive. The probe reads the child's operation health
   * rather than the composite's unconditionally-ok `health`, so a dead child
   * falls through and a real client is started; an aborted caller leaves the
   * session untouched. Returns the fast-path result, or undefined to fall
   * through to the slow path.
   */
  async #tryRetainedFastPath(
    retained: SessionBinding,
    target: BinaryTarget,
    options: Pick<
      BinarySessionOpenOptions,
      "signal" | "snapshot" | "analysisMode"
    >,
  ): Promise<Result<BinaryTarget, AnalysisError> | undefined> {
    const background = options.analysisMode === "background";
    if (background && retained.analysisStart?.state === "failed")
      return undefined;
    if (retained.analysisStart?.state !== "preparing") {
      const live = await this.#retainedClientLive(retained.client, options);
      if (isAborted(options.signal))
        return err(cancelledBy("open_binary", options.signal));
      if (!live) return undefined;
    } else if (isAborted(options.signal))
      return err(cancelledBy("open_binary", options.signal));
    if (options.snapshot !== undefined) {
      const imported = this.importAnalysisSnapshot(options.snapshot);
      if (!imported.ok) return imported;
    }
    this.#active = { ...retained, target };
    const analysisStart = this.#active.analysisStart;
    if (
      background &&
      analysisStart?.state !== "preparing" &&
      (analysisStart?.state !== "ready" ||
        this.#sessionResetCount(this.#active.client) !==
          (analysisStart.sessionResetCount ?? 0))
    )
      this.#startBackgroundAnalysis(this.#active);
    return ok(target);
  }

  #sessionResetCount(client: AnalysisClient): number {
    return (client.sessionResets?.() ?? []).reduce(
      (total, reset) => total + reset.count,
      0,
    );
  }

  #currentAnalysisStart(): AnalysisStartState | undefined {
    const active = this.#active;
    const analysisStart = active?.analysisStart;
    if (active === undefined || analysisStart === undefined) return undefined;
    if (analysisStart.state === "ready") {
      const health = active.client.operationHealthSnapshot?.();
      if (
        this.#sessionResetCount(active.client) !==
          (analysisStart.sessionResetCount ?? 0) ||
        (health !== undefined &&
          health.state !== "idle" &&
          health.state !== "busy")
      )
        return undefined;
    }
    return analysisStart;
  }

  #startBackgroundAnalysis(binding: SessionBinding): void {
    const providerId = binding.route.binding?.identity.id ?? "ghidra";
    const sessionResetCount = this.#sessionResetCount(binding.client);
    binding.analysisStart = {
      state: "preparing",
      providerId,
      sessionResetCount,
    };
    const runId = binding.runId;
    const settle = (result: Result<null, AnalysisError>): void => {
      const active = this.#active;
      if (active === undefined || active.runId !== runId) return;
      if (
        result.ok &&
        this.#sessionResetCount(active.client) !== sessionResetCount
      ) {
        this.#startBackgroundAnalysis(active);
        return;
      }
      active.analysisStart = result.ok
        ? { state: "ready", providerId, sessionResetCount }
        : { state: "failed", providerId, error: result.error };
    };
    const attempt = (async (): Promise<Result<null, AnalysisError>> => {
      if (binding.client.prepareAnalysis !== undefined)
        return binding.client.prepareAnalysis();
      const health = await binding.client.execute("health", {});
      return health.ok ? ok(null) : health;
    })();
    void attempt.then(settle, (cause: unknown) =>
      settle(
        err(
          cause instanceof AnalysisError
            ? cause
            : new ProviderAdapterError(providerId, "health", { cause }),
        ),
      ),
    );
  }

  providerIdentity(operation?: AnalysisOperation): ProviderIdentity {
    return routeProviderIdentity(this.#currentRoute(), operation);
  }

  allowsSnapshotReplay(operation: AnalysisOperation): boolean {
    if (operation === "decompile_all") return false;
    if (this.#activeBundleResources !== undefined) return false;
    return routeAllowsSnapshotReplay(this.#active?.route, operation);
  }

  analysisProfile(
    operation?: AnalysisOperation,
  ): AnalysisProfileCommitment | undefined {
    const profile = this.#active?.profile;
    if (profile === null || profile === undefined) {
      if (operation !== "inspect_native_dispatch_metadata") return undefined;
      return this.#active?.profilelessWorkflowProfile === undefined
        ? undefined
        : structuredClone(this.#active.profilelessWorkflowProfile);
    }
    if (
      operation !== undefined &&
      this.providerIdentity(operation).id !== profile.provider.id
    )
      return undefined;
    return structuredClone(profile);
  }

  onAvailabilityChanged(listener: () => void | Promise<void>): () => void {
    this.#availabilityListeners.add(listener);
    return () => this.#availabilityListeners.delete(listener);
  }

  resolveTarget(
    path: string,
    options: Omit<BinaryTargetResolverOptions, "resources"> = {},
  ) {
    return parseBinaryTarget(path, {
      ...options,
      resources: this.fileResources,
    });
  }

  async previewTarget(
    target: BinaryTarget,
    options: BinarySessionOpenOptions = {},
  ): Promise<Result<ResolvedSessionOpen, AnalysisError>> {
    if (isAborted(options.signal))
      return err(cancelledBy("open_binary", options.signal));
    return finalizedResult(
      await runOwned(
        () =>
          resolveSessionTarget({
            router: this.#providerRouter,
            current: this.#active,
            target,
            options,
            stagedSnapshotMismatch: (target, profile) =>
              this.snapshotMismatch(target, profile),
          }),
        {
          providerId: "rea",
          operation: "open_binary",
          signal: options.signal,
          diagnostics: () => undefined,
        },
      ),
    );
  }

  open(
    path: string,
    options: BinarySessionOpenOptions = {},
  ): Promise<BinaryOpenResult> {
    return this.#open(
      (admitted) =>
        resolveSessionOpen({
          resources: this.fileResources,
          router: this.#providerRouter,
          current: this.#active,
          path,
          options: admitted,
          stagedSnapshotMismatch: (target, profile) =>
            this.snapshotMismatch(target, profile),
        }),
      options,
    );
  }

  openResolvedTarget(
    resolved: Pick<ResolvedSessionOpen, "target" | "route">,
    options: Pick<BinarySessionOpenOptions, "signal" | "snapshot"> = {},
  ): Promise<BinaryOpenResult> {
    return this.#open(
      () =>
        Promise.resolve(
          validateResolvedSessionTarget({
            ...resolved,
            current: this.#active,
            options,
            stagedSnapshotMismatch: (target, profile) =>
              this.snapshotMismatch(target, profile),
          }),
        ),
      options,
    );
  }

  #open(
    resolve: (
      admitted: BinarySessionOpenOptions,
    ) => Promise<Result<ResolvedSessionOpen, AnalysisError>>,
    options: BinarySessionOpenOptions,
  ): Promise<BinaryOpenResult> {
    return this.#serialize(async (admittedThrough) => {
      const attempt = async (): Promise<
        Result<BinaryTarget, AnalysisError>
      > => {
        const refused = this.#targetAcquisitionRefused(
          "open_binary",
          options.signal,
        );
        if (refused !== undefined) return refused;
        const admitted = await this.#withLoadedSnapshot(options);
        if (!admitted.ok) return admitted;
        return this.#openWithinTransition(
          admittedThrough,
          () => resolve(admitted.value),
          admitted.value,
        );
      };
      const result = await attempt();
      if (result.ok) {
        const analysisStart = this.#currentAnalysisStart();
        return options.analysisMode === "background" &&
          analysisStart !== undefined
          ? { ...result, analysisStart }
          : result;
      }
      return {
        ...result,
        selection: this.#openSelectionReceipt(),
        targetAtCompletion:
          this.#active === undefined
            ? null
            : binaryTargetSummary(this.#active.target),
        providerIdAtCompletion:
          this.#active?.route.binding?.identity.id ?? null,
      };
    });
  }

  #openSelectionReceipt(): OpenSelectionReceipt {
    if (this.#active !== undefined)
      return {
        kind: "binary",
        path: this.#active.target.path,
        sha256: this.#active.target.sha256,
        ...(this.#active.target.callerInputPath === undefined
          ? {}
          : { caller_input_path: this.#active.target.callerInputPath }),
      };
    if (this.#activeBundleResources !== undefined)
      return {
        kind: "resources",
        path: this.#activeBundleResources.root.canonicalPath,
        caller_path: this.#activeBundleResources.root.callerPath,
      };
    return { kind: "none" };
  }

  async #withLoadedSnapshot(
    options: BinarySessionOpenOptions,
  ): Promise<Result<BinarySessionOpenOptions, AnalysisError>> {
    if (options.loadSnapshot === undefined) return ok(options);
    if (isAborted(options.signal))
      return err(cancelledBy("open_binary", options.signal));
    const loaded = await options.loadSnapshot();
    if (!loaded.ok) return loaded;
    const { loadSnapshot: _loaded, ...rest } = options;
    return ok({ ...rest, snapshot: loaded.value });
  }

  async #openWithinTransition(
    admittedThrough: number,
    resolve: () => Promise<Result<ResolvedSessionOpen, AnalysisError>>,
    options: Pick<
      BinarySessionOpenOptions,
      "signal" | "snapshot" | "analysisMode"
    >,
  ): Promise<Result<BinaryTarget, AnalysisError>> {
    if (this.#externalMutationCleanupFailure?.cleanupIncomplete === true)
      return err(this.#externalMutationCleanupFailure);
    if (isAborted(options.signal))
      return err(cancelledBy("open_binary", options.signal));
    const resolved = await resolve();
    if (!resolved.ok) return resolved;
    const { target, sameTarget } = resolved.value;
    let { route } = resolved.value;
    let { profile } = route;
    if (isAborted(options.signal))
      return err(cancelledBy("open_binary", options.signal));
    if (
      options.analysisMode === "background" &&
      route.binding?.identity.id !== "ghidra"
    )
      return err(
        new AnalysisCapabilityUnavailableError(
          route.binding?.identity.id ?? route.identity.id,
          "open_binary",
          "Background analysis start is only available for the selected Ghidra target. Omit analysis_mode to open lazily, or select provider_id ghidra.",
          { retry: "change_first" },
        ),
      );
    const activeProfile = this.#active?.profile;
    const sameProfile =
      activeProfile === null || activeProfile === undefined
        ? profile === null
        : profile !== null && analysisProfilesEqual(activeProfile, profile);
    await this.#drainCalls(admittedThrough);
    if (isAborted(options.signal))
      return err(cancelledBy("open_binary", options.signal));
    const unreported = this.#refuseUnreportedRelease("open_binary", {
      active: false,
    });
    if (unreported !== undefined) return err(unreported);
    const cleanup = await this.#retryCleanupBeforeOpen(
      "open_binary",
      options.signal,
    );
    if (!cleanup.ok) return cleanup;
    const retained = sameTarget && sameProfile ? this.#active : undefined;
    if (retained !== undefined) {
      const fastPath = await this.#tryRetainedFastPath(
        retained,
        target,
        options,
      );
      if (fastPath !== undefined) return fastPath;
    }
    const replacing = this.#refuseUnreportedRelease("open_binary", {
      active: true,
    });
    if (replacing !== undefined) return err(replacing);
    const previous = this.#active;
    this.#active = undefined;
    if (previous !== undefined) {
      const closed = await this.#retireClient(previous);
      if (!closed.ok) {
        this.clearSnapshot();
        this.#clearRuntimeAvailability();
        if (isAborted(options.signal))
          return err(
            analysisErrorWithCleanupDependencies(
              cancelledBy("open_binary", options.signal),
              closed.error,
              "open_binary",
            ),
          );
        return closed;
      }
    }
    if (isAborted(options.signal))
      return err(
        await this.#restoreAfterFailedOpen(
          previous,
          cancelledBy("open_binary", options.signal),
        ),
      );
    if (previous !== undefined) {
      const refreshed = await this.#providerRouter.refreshAfterRetirement(
        route,
        target,
        options.signal,
      );
      const admitted = refreshed.ok
        ? validateResolvedSessionTarget({
            target,
            route: refreshed.value,
            current: previous,
            options,
            stagedSnapshotMismatch: (target, profile) =>
              this.snapshotMismatch(target, profile),
          })
        : refreshed;
      if (!admitted.ok)
        return err(
          await this.#restoreAfterFailedOpen(previous, admitted.error),
        );
      route = admitted.value.route;
      profile = route.profile;
    }
    const runId = randomUUID();
    const client = route.createClient(target, {
      runId,
    });
    const run: SessionRun = { client, route, runId };
    if (options.analysisMode !== "background") {
      const started = await client.execute("health", {}, options);
      if (!started.ok) {
        return err(await this.#failedOpen(run, previous, started.error));
      }
    }
    if (isAborted(options.signal)) {
      return err(
        await this.#failedOpen(
          run,
          previous,
          cancelledBy("open_binary", options.signal),
        ),
      );
    }
    const cleanupFailures = trackCleanupFailures(options.signal, "open_binary");
    if (this.#activeBundleResources !== undefined) {
      this.#pendingBundleResourceCleanup.push(this.#activeBundleResources);
      this.#activeBundleResources = undefined;
      const retiredResources = await this.#retryPendingBundleResourceCleanup(
        undefined,
        cleanupFailures.onFailure,
      );
      if (!retiredResources.ok) {
        const primary = cleanupFailures.error ?? retiredResources.error;
        const failed = await this.#failedOpen(
          run,
          previous,
          primary,
          cleanupFailures.onFailure,
        );
        return err(cleanupFailures.error ?? failed);
      }
    }
    if (isAborted(options.signal)) {
      const cancelled = cancelledBy("open_binary", options.signal);
      const failed = await this.#failedOpen(
        run,
        previous,
        cancelled,
        cleanupFailures.onFailure,
      );
      return err(cleanupFailures.error ?? failed);
    }
    const profilelessWorkflowProfile =
      profile === null ? profilelessNativeDispatchProfile(route) : undefined;
    this.#active = {
      target,
      profile,
      ...(profilelessWorkflowProfile === undefined
        ? {}
        : { profilelessWorkflowProfile }),
      ...run,
      nativeSourceAdmitted: false,
    };
    this.#clearRuntimeAvailability();
    this.resetSnapshotInvalidation();
    if (options.snapshot === undefined) {
      if (profile === null) this.clearSnapshot();
      else this.selectSnapshot(target, profile);
    }
    if (options.snapshot !== undefined) {
      const imported = this.importAnalysisSnapshot(options.snapshot);
      if (!imported.ok) {
        this.#active = undefined;
        return err(await this.#failedOpen(run, previous, imported.error));
      }
    }
    if (options.analysisMode === "background")
      this.#startBackgroundAnalysis(this.#active);
    return ok(target);
  }

  withAdmittedExternalMutation<Value>(
    _path: string | undefined,
    signal: AbortSignal | undefined,
    operation: () => Promise<Result<Value, AnalysisError>>,
    completionFailure: (
      value: Result<Value, AnalysisError>,
      error: AnalysisError,
    ) => AnalysisError,
    operationName = "execute_rizin_command",
    cleanupRecovery?: (
      failure: AnalysisError | undefined,
    ) => Promise<Result<null, AnalysisError>>,
  ): Promise<Result<Result<Value, AnalysisError>, AnalysisError>> {
    if (this.#shutdownStarted)
      return Promise.resolve(
        err(
          cancelledBy(
            operationName,
            isAborted(signal) ? signal : OwnerCancellation.ownerClosed,
          ),
        ),
      );
    return this.#serialize(async (admittedThrough) => {
      const refusal = admitExternalMutation(this.#lane());
      if (refusal !== undefined)
        return err(sessionRefusalError(operationName, refusal));
      if (isAborted(signal)) return err(cancelledBy(operationName, signal));
      await this.#drainCalls(admittedThrough);
      if (isAborted(signal)) return err(cancelledBy(operationName, signal));

      if (this.#externalMutationCleanupFailure?.cleanupIncomplete === true) {
        if (cleanupRecovery === undefined)
          return err(this.#externalMutationCleanupFailure);
        const recovered = await cleanupRecovery(
          this.#externalMutationCleanupFailure,
        );
        if (!recovered.ok)
          return err(
            isAborted(signal)
              ? analysisErrorWithCancellation(
                  recovered.error,
                  cancelledBy(operationName, signal),
                )
              : recovered.error,
          );
        if (this.#externalMutationCleanupFailure.cleanupIncomplete)
          return err(
            isAborted(signal)
              ? analysisErrorWithCancellation(
                  this.#externalMutationCleanupFailure,
                  cancelledBy(operationName, signal),
                )
              : this.#externalMutationCleanupFailure,
          );
        this.#externalMutationCleanupFailure = undefined;
      }

      const unreported = this.#refuseUnreportedRelease(operationName, {
        active: true,
      });
      if (unreported !== undefined) return err(unreported);
      const pendingCleanup = await this.#retryPendingCleanup();
      if (!pendingCleanup.ok)
        return err(
          isAborted(signal)
            ? analysisErrorWithCancellation(
                pendingCleanup.error,
                cancelledBy(operationName, signal),
              )
            : pendingCleanup.error,
        );
      if (isAborted(signal)) return err(cancelledBy(operationName, signal));

      const activeAtDispatch = this.#active;
      const retireTarget = activeAtDispatch !== undefined;
      if (retireTarget) this.invalidateSnapshot();
      const value = await operation();
      this.#externalMutationCleanupFailure =
        !value.ok && value.error.cleanupIncomplete ? value.error : undefined;
      if (retireTarget) {
        const retired = await this.#closeActive({});
        if (!retired.ok) {
          const primary = completionFailure(value, retired.error);
          const failure =
            retired.error.cleanupIncomplete && primary !== retired.error
              ? analysisErrorWithCleanupDependencies(
                  primary,
                  retired.error,
                  operationName,
                )
              : primary;
          return err(
            isAborted(signal)
              ? analysisErrorWithCancellation(
                  failure,
                  cancelledBy(operationName, signal),
                )
              : failure,
          );
        }
      }
      if (isAborted(signal))
        return err(
          completionFailure(value, cancelledBy(operationName, signal)),
        );
      return ok(value);
    });
  }

  beginShutdown(): void {
    this.#shutdownStarted = true;
  }

  #targetAcquisitionRefused(
    operation: "open_binary" | "open_bundle_resources",
    signal?: AbortSignal,
  ): Result<never, AnalysisCancelledError> | undefined {
    if (!this.#shutdownStarted) return undefined;
    return err(
      cancelledBy(
        operation,
        isAborted(signal) ? signal : OwnerCancellation.ownerClosed,
      ),
    );
  }

  close(
    options: Parameters<BinarySessionPort["close"]>[0] = {},
  ): Promise<Result<EngineCloseReport | null, AnalysisError>> {
    return this.#serialize(async (admittedThrough) => {
      await this.#drainCalls(admittedThrough);
      return this.#offerCleanupRetry(
        await this.#closeActive(options),
        options.cleanupRetry,
      );
    });
  }

  closeWithSnapshot(
    path: string,
    overwrite: boolean,
    options: Parameters<BinarySessionPort["closeWithSnapshot"]>[2] = {},
  ): Promise<Result<ClosedWithSnapshot, AnalysisError>> {
    return this.#serialize(async (admittedThrough) => {
      await this.#drainCalls(admittedThrough);
      const { signal } = options;
      if (isAborted(signal)) return err(cancelledBy("close_binary", signal));
      const snapshot = await this.prepareAnalysisSnapshot(
        "close_binary",
        signal,
      );
      if (!snapshot.ok) return snapshot;
      const written = await this.writeAnalysisSnapshot(
        snapshot.value,
        path,
        overwrite,
        signal === undefined
          ? undefined
          : { signal, operation: "close_binary" },
      );
      if (!written.ok) return written;
      const receipt: SavedAnalysisSnapshot = {
        ...written.value,
        primitive_entries: snapshot.value.entries.length,
        workflow_entries: snapshot.value.workflow_entries.length,
        evidence_records: snapshot.value.evidence_bundle.records.length,
      };
      const closed = this.#offerCleanupRetry(
        await this.#closeActive(options),
        options.cleanupRetry,
      );
      return closed.ok
        ? ok(closed.value === null ? receipt : { ...receipt, ...closed.value })
        : err(retainCloseOutcome(closed.error, { saved_snapshot: receipt }));
    });
  }

  dispose(
    options: Parameters<BinarySessionPort["dispose"]>[0] = {},
  ): Promise<Result<null, AnalysisError>> {
    this.beginShutdown();
    return this.#serialize(async (admittedThrough) => {
      await this.#drainCalls(admittedThrough);
      const closed = await this.#closeActive(options);
      if (!closed.ok) return closed;
      this.disposeInvestigationRecords();
      return ok(null);
    });
  }

  resetInvestigation(
    options: Parameters<BinarySessionPort["resetInvestigation"]>[0] = {},
  ): Promise<Result<ResetInvestigationReceipt, AnalysisError>> {
    if (this.#shutdownStarted)
      return Promise.resolve(
        err(
          cancelledBy(
            "reset_investigation",
            isAborted(options.signal)
              ? options.signal
              : OwnerCancellation.ownerClosed,
          ),
        ),
      );
    return this.#serialize(async (admittedThrough) => {
      await this.#drainCalls(admittedThrough);
      if (isAborted(options.signal))
        return err(cancelledBy("reset_investigation", options.signal));
      const adapterResources = await options.retryCleanup?.();
      if (adapterResources !== undefined && !adapterResources.ok)
        return adapterResources;
      if (this.#externalMutationCleanupFailure?.cleanupIncomplete === true)
        return err(this.#externalMutationCleanupFailure);
      const unreported = this.#refuseUnreportedRelease("reset_investigation", {
        active: false,
      });
      if (unreported !== undefined) return err(unreported);
      const pending = await this.#retryPendingCleanup();
      if (!pending.ok) return pending;
      const bundles = await this.#retryPendingBundleResourceCleanup();
      if (!bundles.ok) return bundles;
      const files = await this.closeFileResources();
      if (!files.ok) return files;
      if (this.#providerRouter.hasPendingOwnedResources()) {
        const candidates = await this.#providerRouter.closeOwnedResources();
        if (!candidates.ok) return candidates;
      }
      if (isAborted(options.signal))
        return err(cancelledBy("reset_investigation", options.signal));
      const statistics = this.investigationStatistics();
      let saved: ResetInvestigationReceipt["saved_bundle"];
      if (options.savePath !== undefined) {
        const snapshot = await this.snapshotEvidenceBundle(
          "reset_investigation",
          options.signal,
        );
        if (!snapshot.ok) return snapshot;
        const bundle = snapshot.value;
        const written = await writeEvidenceBundle(
          bundle,
          options.savePath,
          overwriteExceptOpenTarget(
            options.overwrite ?? false,
            this.activeTarget(),
          ),
          this.fileResources,
          options.signal,
          "reset_investigation",
          { operation: "reset_investigation" },
        );
        if (!written.ok) return written;
        saved = evidenceBundleExportReceipt(bundle, written.value);
      }
      if (isAborted(options.signal))
        return err(
          cancelledBy(
            "reset_investigation",
            options.signal,
            saved === undefined ? {} : { diagnostics: { saved_bundle: saved } },
          ),
        );
      this.clearInvestigationRecords();
      return ok({
        cleared_evidence_records: statistics.evidence_records,
        cleared_unknown_revisions: statistics.unknown_revisions,
        cleared_unknown_heads: statistics.unknown_heads,
        retained_target:
          this.#active !== undefined ||
          this.#activeBundleResources !== undefined,
        ...(saved === undefined ? {} : { saved_bundle: saved }),
      });
    });
  }

  #offerCleanupRetry<Value>(
    closed: Result<Value, AnalysisError>,
    retry: AnalysisCleanupRetry | undefined,
  ): Result<Value, AnalysisError> {
    this.#lastCloseCleanupFailure = undefined;
    if (
      !closed.ok &&
      retry !== undefined &&
      closed.error.cleanupIncomplete &&
      this.#retainsCloseCleanup() &&
      this.#unsavedCloseReport(false) === null
    ) {
      closed.error.bindCleanupRetry(retry);
      this.#lastCloseCleanupFailure = closed.error;
    }
    return closed;
  }

  sessionLane(): SessionLane {
    return this.#lane();
  }

  #lane(): SessionLane {
    if (this.#activeBundleResources !== undefined)
      return { kind: "bundle_resources" };
    if (this.#active === undefined) {
      const cleanup = this.#statusCleanup();
      return {
        kind: "none",
        cleanupRetry: cleanup?.kind === "retained" ? cleanup.retry : undefined,
      };
    }
    return {
      kind: "analysis",
      bindingId: this.#active.route.binding?.identity.id,
    };
  }

  #statusCleanup(): BinarySessionCleanup | undefined {
    const external =
      this.#externalMutationCleanupFailure?.cleanupIncomplete === true;
    const providers = this.#active?.client.pendingCommandStops?.() ?? [];
    if (providers.length > 0) {
      return {
        kind: "active_commands",
        providers,
        canOfferClose: !external && this.#unsavedCloseReport(true) === null,
      };
    }
    if (!external && !this.#retainsCloseCleanup()) return undefined;
    return {
      kind: "retained",
      retry:
        !external &&
        this.#active === undefined &&
        this.#activeBundleResources === undefined
          ? this.#lastCloseCleanupFailure?.cleanupRetry
          : undefined,
    };
  }

  #retainsCloseCleanup(): boolean {
    return (
      this.#pendingCleanup !== undefined ||
      this.#pendingBundleResourceCleanup.length > 0 ||
      this.hasPendingFileResources ||
      this.#providerRouter.hasPendingOwnedResources()
    );
  }

  #unsavedCloseReport(active: boolean): EngineCloseReport | null {
    return (
      this.#pendingCleanup?.run.client.unsavedCloseReport?.() ??
      (active ? (this.#active?.client.unsavedCloseReport?.() ?? null) : null)
    );
  }

  #refuseUnreportedRelease(
    operation: string,
    { active }: { readonly active: boolean },
  ): AnalysisError | undefined {
    const report = this.#unsavedCloseReport(active);
    if (report === null) return undefined;
    return new AnalysisCapabilityUnavailableError(
      this.#pendingCleanup?.run.route.identity.id ??
        this.#active?.route.identity.id ??
        "rea",
      operation,
      "this session holds Program edits whose checkpoint save was refused, and this call would release them without reporting it",
      {
        userMessage: `Another REA session saved this target's checkpoint at ${JSON.stringify(report.checkpoint.directory)} first, so this session's Program edits cannot be saved; ${operation} would discard them.`,
        remediationAction:
          "Call close_binary first: it discards those edits and reports it. Then repeat this call, and reapply the edits to the current checkpoint if you still need them.",
      },
    );
  }

  async #closeActive(
    options: Pick<ExecutionOptions, "progress"> & {
      readonly retainProviderDocuments?: boolean;
    },
    onCleanupFailure?: (failure: AnalysisError) => void,
  ): Promise<Result<EngineCloseReport | null, AnalysisError>> {
    const previous = this.#active;
    const previousResources = this.#activeBundleResources;
    this.#active = undefined;
    this.#activeBundleResources = undefined;
    if (previousResources !== undefined)
      this.#pendingBundleResourceCleanup.push(previousResources);
    const closing =
      previous === undefined
        ? this.#retryPendingCleanup(
            options.progress,
            options.retainProviderDocuments,
            onCleanupFailure,
          )
        : this.#retireClient(previous, {
            ...(options.progress === undefined
              ? {}
              : { progress: options.progress }),
            ...(options.retainProviderDocuments === true
              ? { retainDocument: true }
              : {}),
            ...(onCleanupFailure === undefined ? {} : { onCleanupFailure }),
          });
    this.clearEngineRecords();
    this.#clearRuntimeAvailability();
    const closed = await closing;
    const fileResources = await this.closeFileResources();
    if (!fileResources.ok) onCleanupFailure?.(fileResources.error);
    const candidateResources = await this.#providerRouter.closeOwnedResources();
    if (!candidateResources.ok) onCleanupFailure?.(candidateResources.error);
    const bundleClosed = await this.#retryPendingBundleResourceCleanup(
      options.progress,
      onCleanupFailure,
    );
    const resourceFailures = [
      ...(bundleClosed.ok ? [] : [bundleClosed.error]),
      ...(fileResources.ok ? [] : [fileResources.error]),
      ...(candidateResources.ok ? [] : [candidateResources.error]),
    ];
    let resourceFailure = resourceFailures[0];
    for (const next of resourceFailures.slice(1))
      if (resourceFailure !== undefined) {
        resourceFailure = analysisErrorWithCloseRejections(
          resourceFailure,
          next,
          "close_binary",
        );
      }
    if (resourceFailure === undefined) return closed;
    return err(
      retainCloseOutcome(
        closed.ok
          ? resourceFailure
          : analysisErrorWithCloseRejections(
              closed.error,
              resourceFailure,
              "close_binary",
            ),
        closed,
      ),
    );
  }

  async #retryCleanupBeforeOpen(
    operation: "open_binary" | "open_bundle_resources",
    signal: AbortSignal | undefined,
  ): Promise<Result<null, AnalysisError>> {
    const failures = trackCleanupFailures(signal, operation);
    const binary = await this.#retryPendingCleanup(
      undefined,
      undefined,
      failures.onFailure,
    );
    if (!binary.ok) return err(failures.cancellationError ?? binary.error);
    const bundle = await this.#retryPendingBundleResourceCleanup(
      undefined,
      failures.onFailure,
    );
    if (!bundle.ok) return err(failures.cancellationError ?? bundle.error);
    return isAborted(signal) ? err(cancelledBy(operation, signal)) : ok(null);
  }

  async #retryPendingBundleResourceCleanup(
    progress?: ExecutionOptions["progress"],
    onCleanupFailure?: (failure: AnalysisError) => void,
  ): Promise<Result<null, AnalysisError>> {
    if (this.#pendingBundleResourceCleanup.length === 0) return ok(null);
    const pending = this.#pendingBundleResourceCleanup;
    const retained: ActiveBundleResourceSession[] = [];
    let failure: AnalysisError | undefined;
    for (const session of pending) {
      const closed = await closeAnalysisClient(
        session.client,
        "bundle-resources",
        {
          ...(progress === undefined ? {} : { progress }),
          ...(onCleanupFailure === undefined ? {} : { onCleanupFailure }),
        },
      );
      if (!closed.ok) {
        retained.push(session);
        failure =
          failure === undefined
            ? closed.error
            : analysisErrorWithCloseRejections(
                failure,
                closed.error,
                "close_binary",
              );
      }
    }
    this.#pendingBundleResourceCleanup = retained;
    return failure === undefined ? ok(null) : err(failure);
  }

  async #retireClient(
    run: SessionRun,
    options: Pick<ExecutionOptions, "progress"> & {
      readonly retainDocument?: boolean;
      readonly onCleanupFailure?: (failure: AnalysisError) => void;
    } = {},
  ): Promise<Result<EngineCloseReport | null, AnalysisError>> {
    this.#pendingCleanup = {
      run,
      retainDocument: options.retainDocument === true,
      release: new AnalysisCleanupRelease(),
    };
    return this.#retryPendingCleanup(
      options.progress,
      undefined,
      options.onCleanupFailure,
    );
  }

  async #retryPendingCleanup(
    progress?: ExecutionOptions["progress"],
    retainDocument?: boolean,
    onCleanupFailure?: (failure: AnalysisError) => void,
  ): Promise<Result<EngineCloseReport | null, AnalysisError>> {
    let pending = this.#pendingCleanup;
    if (pending === undefined) return ok(null);
    if (retainDocument !== undefined) {
      pending = { ...pending, retainDocument };
      this.#pendingCleanup = pending;
    }
    const closed = await closeAnalysisClient(
      pending.run.client,
      pending.run.route.identity.id,
      {
        ...(progress === undefined ? {} : { progress }),
        ...(pending.retainDocument ? { retainDocument: true } : {}),
        onCleanupFailure: (failure) => {
          pending.release.bindUnowned(failure);
          onCleanupFailure?.(failure);
        },
      },
    );
    if (closed.ok) {
      pending.release.confirm();
      this.#pendingCleanup = undefined;
    } else pending.release.bindUnowned(closed.error);
    return closed;
  }

  async #failedOpen(
    run: SessionRun,
    previous: SessionBinding | undefined,
    primary: AnalysisError,
    onCleanupFailure?: (failure: AnalysisError) => void,
  ): Promise<AnalysisError> {
    const closed = await this.#retireClient(
      run,
      onCleanupFailure === undefined ? {} : { onCleanupFailure },
    );
    if (!closed.ok) {
      if (previous !== undefined) this.#clearUnrestoredSnapshot();
      return analysisErrorWithCloseRejection(
        primary,
        closed.error,
        "open_binary",
      );
    }
    return this.#restoreAfterFailedOpen(previous, primary);
  }

  async #restoreAfterFailedOpen(
    previous: SessionBinding | undefined,
    primary: AnalysisError,
  ): Promise<AnalysisError> {
    const restored = await this.#restore(previous);
    if (restored.ok) return primary;
    this.#clearUnrestoredSnapshot();
    primary.retainSecondaryFailure(restored.error, {
      restoration_error: projectAnalysisError(
        primaryAnalysisError(restored.error),
      ),
    });
    return restored.error.cleanupIncomplete
      ? analysisErrorWithCloseRejection(primary, restored.error, "open_binary")
      : primary;
  }

  status(options: BinarySessionStatusOptions = {}): Promise<JsonValue> {
    return options.refreshCandidates === true
      ? this.#serialize(() => this.#status(options), { abortPrompts: false })
      : this.#status(options);
  }

  #status(options: BinarySessionStatusOptions): Promise<JsonValue> {
    const resourceRun = this.#activeBundleResources;
    const run =
      this.#active ??
      resourceRun ??
      this.#pendingBundleResourceCleanup[0] ??
      this.#pendingCleanup?.run;
    const client = run?.client;
    const analysisStart = this.#currentAnalysisStart();
    return binarySessionStatus({
      ...options,
      investigation: this.investigationStatistics(),
      target: this.#active?.target,
      ...(resourceRun === undefined
        ? {}
        : {
            bundleResourceRoot: resourceRun.root,
            resourceCapabilities: resourceRun.capabilities,
          }),
      route: this.#currentRoute(),
      router: this.#providerRouter,
      runtimeUnavailability: this.#runtimeAvailability.entries,
      runId: run?.runId,
      sessionResets: client?.sessionResets?.() ?? [],
      runtimeLineageSnapshots: client?.runtimeLineageSnapshots?.() ?? [],
      requestActivitySnapshots: client?.requestActivitySnapshots?.() ?? [],
      providerOperationHealth: client?.operationHealthSnapshot?.() ?? null,
      ...(analysisStart === undefined ? {} : { analysisStart }),
      cleanup: this.#statusCleanup(),
    });
  }

  activeTarget(): BinaryTarget | undefined {
    return this.#active === undefined
      ? undefined
      : structuredClone(this.#active.target);
  }

  protected override snapshotExportBinding() {
    if (this.#activeBundleResources !== undefined)
      return err(new ResourceSnapshotMismatchError("export"));
    return super.snapshotExportBinding();
  }

  override importAnalysisSnapshot(snapshot: AnalysisSnapshot) {
    if (this.#activeBundleResources !== undefined)
      return err(new ResourceSnapshotMismatchError("import"));
    return super.importAnalysisSnapshot(snapshot);
  }

  protected activeAnalysisBinding() {
    return this.#active;
  }

  execute(
    name: Parameters<AnalysisOperationPort["execute"]>[0],
    arguments_: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    return this.#trackedExecute(name, arguments_, options);
  }

  executeForDirectObservation(
    name: Parameters<AnalysisOperationPort["execute"]>[0],
    arguments_: Readonly<Record<string, JsonValue>>,
    evidenceParameters: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    return this.#trackedExecute(name, arguments_, options, evidenceParameters);
  }

  #trackedExecute(
    name: Parameters<AnalysisOperationPort["execute"]>[0],
    arguments_: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
    recoveryParameters?: Readonly<Record<string, JsonValue>>,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    if (this.#shutdownStarted)
      return Promise.resolve(
        err(
          cancelledBy(
            name,
            isAborted(options?.signal)
              ? options.signal
              : OwnerCancellation.ownerClosed,
          ),
        ),
      );
    const generation = this.#transitionGeneration;
    const call = this.#execute(name, arguments_, options, this.#transition, {
      recoveryParameters,
    });
    this.#calls.set(call, generation);
    return call.finally(() => this.#calls.delete(call));
  }

  withReadyProviderResult<Value>(
    name: Parameters<AnalysisOperationPort["execute"]>[0],
    arguments_: Readonly<Record<string, JsonValue>>,
    project: (
      execution: AnalysisExecution,
      signal: AbortSignal,
    ) => Promise<Value>,
    options?: Pick<ExecutionOptions, "signal" | "selectorOrigin" | "workScope">,
  ): Promise<Result<Value, AnalysisError> | undefined> {
    const active = this.#active;
    if (
      this.#shutdownStarted ||
      this.#transitionPending > 0 ||
      active === undefined ||
      active.client.executeIfReady === undefined
    )
      return Promise.resolve(undefined);

    const controller = new AbortController();
    this.#promptCompletionControllers.add(controller);
    const signal =
      options?.signal === undefined
        ? controller.signal
        : AbortSignal.any([controller.signal, options.signal]);
    const generation = this.#transitionGeneration;
    const execute = active.client.executeIfReady.bind(active.client);
    const call = (async (): Promise<
      Result<Value, AnalysisError> | undefined
    > => {
      const result = await execute(name, arguments_, { ...options, signal });
      if (!result?.ok) return result;
      if (isAborted(signal)) return err(cancelledBy(name, signal));
      const projected = await project(result.value, signal);
      return isAborted(signal) ? err(cancelledBy(name, signal)) : ok(projected);
    })();
    this.#calls.set(call, generation);
    return call.finally(() => {
      this.#calls.delete(call);
      this.#promptCompletionControllers.delete(controller);
    });
  }

  withAdmittedAnalysis<Value>(
    operationName: string,
    signal: AbortSignal | undefined,
    operation: (analysis: AnalysisOperationPort) => Promise<Value>,
  ): Promise<Result<Value, AnalysisError>> {
    if (this.#shutdownStarted)
      return Promise.resolve(
        err(
          cancelledBy(
            operationName,
            isAborted(signal) ? signal : OwnerCancellation.ownerClosed,
          ),
        ),
      );
    const generation = this.#transitionGeneration;
    const transition = this.#transition;
    const call = (async (): Promise<Result<Value, AnalysisError>> => {
      const admission = await this.#waitForTransition(
        operationName,
        signal,
        transition,
      );
      if (!admission.ok) return admission;
      return ok(
        await operation({
          resourceScope: this.resourceScope,
          isOperationAvailable: (name) => this.#currentlyAvailable(name),
          execute: (name, arguments_, options) =>
            this.#execute(name, arguments_, options, Promise.resolve(), {
              callerOperation: operationName,
            }),
          lookupCachedExecution: (name, arguments_, options) =>
            this.lookupCachedExecution(name, arguments_, options),
          retainResolvedExecution: (name, arguments_, execution, options) =>
            this.retainResolvedExecution(name, arguments_, execution, options),
        }),
      );
    })();
    this.#calls.set(call, generation);
    return call.finally(() => this.#calls.delete(call));
  }

  async #execute(
    name: Parameters<AnalysisOperationPort["execute"]>[0],
    arguments_: Readonly<Record<string, JsonValue>>,
    options: ExecutionOptions | undefined,
    transition: Promise<void>,
    {
      callerOperation,
      recoveryParameters,
    }: {
      readonly callerOperation?: string;
      readonly recoveryParameters?:
        | Readonly<Record<string, JsonValue>>
        | undefined;
    } = {},
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const transitioned = await this.#waitForTransition(
      name,
      options?.signal,
      transition,
    );
    if (!transitioned.ok) return transitioned;
    const admission = admitActiveTargetOperation(name, this.#lane());
    if (admission !== undefined)
      return err(sessionRefusalError(name, admission));
    const resources = this.#activeBundleResources;
    if (resources !== undefined) {
      const result = unrecordedExecution(
        await resources.client.execute(name, arguments_, options),
      );
      if (!result.ok) return result;
      const execution = { ...result.value, subject: null };
      return ok(execution);
    }
    const sessionBinding = this.#active;
    if (sessionBinding === undefined)
      throw invariantViolation(
        `Session admission admitted ${name} without a target`,
      );
    const prepared = prepareSessionExecution({
      active: sessionBinding,
      operation: name,
      callerOperation,
      parameters: arguments_,
      snapshotContext: options?.snapshotContext,
      nativeSourceAdmitted: sessionBinding?.nativeSourceAdmitted === true,
      isOperationAvailable: (operation) => this.#currentlyAvailable(operation),
      isOperationAdvertised: options?.isOperationAdvertised,
      unboundOperationError: (operation, route) =>
        this.#providerRouter.unboundOperationError(operation, route),
      alternativeProvider: (operation) =>
        this.#providerRouter.alternativeProviderFor(
          sessionBinding.route,
          operation,
        ),
      lookupSnapshot: (target, profile, operation, parameters) =>
        this.lookupSnapshot(
          target,
          profile,
          operation,
          parameters,
          options?.snapshotContext,
        ),
    });
    if (!prepared.ok) return prepared;
    const { active, capability, profile, cacheable, cached } = prepared.value;
    if (cached !== undefined) return ok(cached);
    if (capability.effects.mutatesArtifact) this.invalidateSnapshot();
    const dispatch = this.#runtimeAvailability.dispatch();
    const executionOptions =
      name === "inspect_macho" || name === "inspect_signature"
        ? {
            ...options,
            bundleExecutableProvenance:
              bundleExecutableProvenance(active.target) ?? null,
          }
        : options;
    const sessionResetCountAtDispatch =
      capability.provider.id === "ghidra"
        ? this.#sessionResetCount(active.client)
        : undefined;
    const dispatched = await active.client.execute(
      name,
      arguments_,
      executionOptions,
    );
    const result = unrecordedExecution(dispatched);
    const profiled = bindExecutionTarget(
      commitExecutionProfile(name, result, profile),
      name,
      active.target,
    );
    const covered =
      profiled.ok &&
      (name === "procedure_callers" || name === "procedure_callees") &&
      profiled.value.relationshipCoverage === undefined
        ? ok({
            ...profiled.value,
            relationshipCoverage: {
              status: "unknown" as const,
              reason:
                "Provider did not report relationship coverage for this observation.",
              limited_directions:
                name === "procedure_callers"
                  ? (["callers"] as ["callers"])
                  : (["callees"] as ["callees"]),
            },
          })
        : profiled;
    const captured = covered.ok
      ? ok(bindFreshNativeExecution(covered.value, active.route))
      : covered;
    const observed = captured.ok
      ? deliverSessionLimitations(
          captured.value,
          captured.value.subject ?? active.target,
          this.#sessionLimitations,
          (input, _contextOperation, additional) =>
            this.admitRecoveryObservation(input, name, additional),
        )
      : captured;
    if (captured.ok && !observed.ok) {
      recoverProviderSourceFailure({
        error: observed.error,
        operation: name,
        parameters: recoveryParameters ?? arguments_,
        execution: carrySessionExecutionProvenance(captured.value, {
          ...captured.value,
          sourceEvidence: captured.value.sourceEvidence ?? [],
          subject:
            captured.value.subject === undefined
              ? active.target
              : captured.value.subject,
        }),
        admit: this.admitRecoveryObservation.bind(this),
        evidenceForAnalysis: this.evidenceForAnalysis.bind(this),
      });
    }
    const recordingRefusal = (
      execution: AnalysisExecution,
      selected: AnalysisProfileCommitment,
    ): string | undefined => {
      const reason = this.snapshotRecordingRefusal({
        target: active.target,
        profile: selected,
        operation: name,
        parameters: arguments_,
        execution,
      });
      return reason === undefined
        ? undefined
        : snapshotNotSavedLimitation(reason);
    };
    const refusal =
      observed.ok && options?.snapshotContext === "one-shot-target"
        ? (oneShotSnapshotReplayRefusal({
            operation: name,
            descriptor: capability,
            parameters: arguments_,
            execution: observed.value,
            profiled: profile !== undefined,
          }) ??
          (profile === undefined
            ? undefined
            : recordingRefusal(observed.value, profile)))
        : undefined;
    const execution =
      refusal === undefined || !observed.ok
        ? observed
        : ok(
            carrySessionExecutionProvenance(observed.value, {
              ...observed.value,
              limitations: [...observed.value.limitations, refusal],
            }),
          );
    const currentBinding = this.#active;
    if (
      execution.ok &&
      capability.provider.id === "ghidra" &&
      currentBinding !== undefined &&
      currentBinding.runId === sessionBinding?.runId
    ) {
      currentBinding.nativeSourceAdmitted = true;
      if (
        currentBinding.analysisStart !== undefined &&
        sessionResetCountAtDispatch !== undefined &&
        this.#sessionResetCount(currentBinding.client) ===
          sessionResetCountAtDispatch
      )
        currentBinding.analysisStart = {
          state: "ready",
          providerId: currentBinding.analysisStart.providerId,
          sessionResetCount: sessionResetCountAtDispatch,
        };
    }
    if (
      this.#runtimeAvailability.observe(
        dispatch,
        capability,
        active.route.capabilities.values(),
        execution,
      )
    )
      this.#emitAvailabilityChanged();
    if (execution.ok && execution.value.sourceEvidence !== undefined) {
      const sourcesRecorded = recordEvidenceSources(
        (source) => this.recordEvidence(source),
        execution.value.sourceEvidence,
      );
      if (!sourcesRecorded.ok) {
        recoverProviderSourceFailure({
          error: sourcesRecorded.error,
          operation: name,
          parameters: recoveryParameters ?? arguments_,
          execution: carrySessionExecutionProvenance(execution.value, {
            ...execution.value,
            sourceEvidence: execution.value.sourceEvidence,
            subject:
              execution.value.subject === undefined
                ? active.target
                : execution.value.subject,
          }),
          admit: this.admitRecoveryObservation.bind(this),
          evidenceForAnalysis: this.evidenceForAnalysis.bind(this),
        });
        return sourcesRecorded;
      }
    }
    if (execution.ok)
      return this.#retainCompletedExecution({
        active,
        capability,
        profile,
        operation: name,
        parameters: arguments_,
        execution: execution.value,
        cacheable,
        ...(options?.snapshotContext === undefined
          ? {}
          : { snapshotContext: options.snapshotContext }),
      });
    return execution;
  }

  lookupCachedExecution(
    name: Parameters<AnalysisOperationPort["execute"]>[0],
    arguments_: Readonly<Record<string, JsonValue>>,
    options?: Pick<ExecutionOptions, "snapshotContext">,
  ): AnalysisExecution | undefined {
    if (this.#shutdownStarted || this.#activeBundleResources !== undefined)
      return undefined;
    const active = this.#active;
    if (active === undefined) return undefined;
    const capability = active.route.capabilities.get(name);
    if (capability?.available !== true) return undefined;
    const profile = profileForCapability(active.profile, capability);
    if (
      profile === undefined ||
      !isSnapshotCacheable(
        name,
        capability,
        arguments_,
        options?.snapshotContext,
      ) ||
      (requiresNativeSourceAdmissionBeforeReplay(capability.provider.id) &&
        !active.nativeSourceAdmitted)
    )
      return undefined;
    return this.lookupSnapshot(
      active.target,
      profile,
      name,
      arguments_,
      options?.snapshotContext,
    );
  }

  retainResolvedExecution(
    operation: Parameters<AnalysisOperationPort["execute"]>[0],
    parameters: Readonly<Record<string, JsonValue>>,
    execution: AnalysisExecution,
    options?: Pick<ExecutionOptions, "snapshotContext">,
  ): Result<AnalysisExecution, AnalysisError> {
    if (this.#shutdownStarted || this.#activeBundleResources !== undefined)
      return ok(execution);
    const active = this.#active;
    if (active === undefined) return ok(execution);
    const capability = active.route.capabilities.get(operation);
    if (capability?.available !== true) return ok(execution);
    const profile = profileForCapability(active.profile, capability);
    const cacheable =
      profile !== undefined &&
      isSnapshotCacheable(
        operation,
        capability,
        parameters,
        options?.snapshotContext,
      );
    const refusal =
      options?.snapshotContext === "one-shot-target" &&
      cacheable &&
      execution.cachePolicy !== "live" &&
      profile !== undefined
        ? this.snapshotRecordingRefusal({
            target: active.target,
            profile,
            operation,
            parameters,
            execution,
          })
        : undefined;
    const refusalLimitation =
      refusal === undefined ? undefined : snapshotNotSavedLimitation(refusal);
    const observed =
      refusalLimitation === undefined ||
      execution.limitations.includes(refusalLimitation)
        ? execution
        : {
            ...execution,
            limitations: [...execution.limitations, refusalLimitation],
          };
    return this.#retainCompletedExecution({
      active,
      capability,
      profile,
      operation,
      parameters,
      execution: carrySessionExecutionProvenance(execution, observed),
      cacheable,
      ...(options?.snapshotContext === undefined
        ? {}
        : { snapshotContext: options.snapshotContext }),
    });
  }

  #retainCompletedExecution(input: {
    readonly active: Pick<SessionBinding, "target">;
    readonly capability: CapabilityDescriptor;
    readonly profile: AnalysisProfileCommitment | undefined;
    readonly operation: Parameters<AnalysisOperationPort["execute"]>[0];
    readonly parameters: Readonly<Record<string, JsonValue>>;
    readonly execution: AnalysisExecution;
    readonly cacheable: boolean;
    readonly snapshotContext?: ExecutionOptions["snapshotContext"];
  }): Result<AnalysisExecution, AnalysisError> {
    const {
      active,
      capability,
      profile,
      operation,
      parameters,
      execution,
      cacheable,
      snapshotContext,
    } = input;
    if (
      !isSourceEvidenceRetainable(operation, capability, parameters, {
        snapshotContext,
        requiresSourceEvidence: execution.requiresSourceEvidence === true,
      }) ||
      profile === undefined
    )
      return ok(execution);
    const evidenceExecution = {
      ...execution,
      analysisProfile: profile,
      subject:
        execution.subject === undefined ? active.target : execution.subject,
    };
    const admitted = admitCompletedAnalysis(
      operation,
      parameters,
      evidenceExecution,
      {
        callerTarget: active.target,
        metadata: sessionExecutionEvidenceMetadata(execution),
        admit: this.admitRecoveryObservation.bind(this),
      },
    );
    if (!admitted.ok) return admitted;
    const evidence = withSessionExecutionProvenance(
      execution,
      createAnalysisExecutionEvidence(
        operation,
        parameters,
        evidenceExecution,
        "observed",
        { callerTarget: active.target, immutable: true },
      ),
    );
    const recorded = this.recordEvidence(evidence);
    if (!recorded.ok) {
      // The provider finished. A full ledger must not discard that observation.
      recorded.error.retainPartialObservation(evidence);
      return recorded;
    }
    const authenticated = this.evidenceForAnalysis(evidence.evidence_id);
    const identified = carrySessionExecutionProvenance(execution, {
      ...execution,
      evidenceId: evidence.evidence_id,
    });
    const retained =
      authenticated === undefined
        ? identified
        : bindSessionEvidenceExecution(
            identified,
            authenticated,
            active.target.callerInputPath,
          );
    if (cacheable && execution.cachePolicy !== "live")
      this.recordSnapshot({
        target: active.target,
        profile,
        operation,
        parameters,
        execution: retained,
        evidence: authenticated ?? evidence,
      });
    return ok(retained);
  }

  #currentlyAvailable(operation: string): boolean {
    const active = this.#active;
    const descriptor = active?.route.capabilities.get(operation);
    return (
      descriptor !== undefined &&
      currentRouteCapability(
        descriptor,
        active?.target,
        this.#runtimeAvailability.entries,
      ).available
    );
  }

  #clearRuntimeAvailability(): void {
    if (this.#runtimeAvailability.clear()) this.#emitAvailabilityChanged();
  }

  #emitAvailabilityChanged(): void {
    for (const listener of this.#availabilityListeners) {
      try {
        const notification = listener();
        if (notification !== undefined) {
          // best-effort cleanup: async observer notifications must not reject
          // unhandled; state transitions and other listeners continue.
          void notification.catch(() => undefined);
        }
      } catch (cause: unknown) {
        void cause;
      }
    }
  }

  #currentRoute(): SessionProviderRoute {
    return this.#active?.route ?? this.#providerRouter.initialRoute();
  }

  #serialize<T>(
    operation: (admittedThrough: number) => Promise<T>,
    options: { readonly abortPrompts?: boolean } = {},
  ): Promise<T> {
    if (options.abortPrompts !== false)
      for (const controller of this.#promptCompletionControllers)
        controller.abort(OwnerCancellation.noLongerNeeded);
    this.#transitionPending += 1;
    // Later calls wait for this transition and must not be included in its drain.
    const admittedThrough = this.#transitionGeneration++;
    const perform = (): Promise<T> => operation(admittedThrough);
    const result = this.#transition.then(perform, perform);
    this.#transition = result.then(
      () => undefined,
      () => undefined,
    );
    const finish = (): void => {
      this.#transitionPending -= 1;
    };
    void result.then(finish, finish);
    return result;
  }

  async #drainCalls(admittedThrough: number): Promise<void> {
    await Promise.allSettled(
      [...this.#calls]
        .filter(([, generation]) => generation <= admittedThrough)
        .map(([call]) => call),
    );
  }

  async #retainedClientLive(
    client: AnalysisClient,
    options: Pick<BinarySessionOpenOptions, "signal">,
  ): Promise<boolean> {
    if (client.reuseReadiness?.() === "blocked") return false;
    const snapshot = client.operationHealthSnapshot?.();
    if (snapshot !== undefined)
      return snapshot.state === "idle" || snapshot.state === "busy";
    try {
      return (await client.execute("health", {}, options)).ok;
    } catch {
      return false;
    }
  }

  /** The retired target did not return, so its snapshot binding must not block the next open. */
  #clearUnrestoredSnapshot(): void {
    if (this.#active !== undefined) return;
    this.clearSnapshot();
    this.#clearRuntimeAvailability();
  }

  async #restore(
    previous: SessionBinding | undefined,
  ): Promise<Result<null, AnalysisError>> {
    if (previous === undefined) return ok(null);
    const refreshed = await this.#providerRouter.refreshAfterRetirement(
      previous.route,
      previous.target,
    );
    if (!refreshed.ok) return refreshed;
    const route = refreshed.value;
    const runId = randomUUID();
    const client = route.createClient(previous.target, {
      runId,
    });
    const run: SessionRun = { client, route, runId };
    const started = await client.execute("health", {});
    if (started.ok) {
      const { analysisStart: retiredStart, ...restored } = previous;
      this.#active = {
        ...restored,
        profile: route.profile,
        ...run,
        nativeSourceAdmitted: false,
      };
      this.#clearRuntimeAvailability();
      if (retiredStart?.state === "preparing")
        this.#startBackgroundAnalysis(this.#active);
      return ok(null);
    }
    const closed = await this.#retireClient(run);
    return closed.ok
      ? err(started.error)
      : err(
          analysisErrorWithCloseRejection(
            started.error,
            closed.error,
            "open_binary",
          ),
        );
  }

  async #waitForTransition(
    operation: string,
    signal: AbortSignal | undefined,
    transition: Promise<void>,
  ): Promise<Result<undefined, AnalysisCancelledError>> {
    const waited = await waitForAbortable(transition, signal);
    if (waited instanceof AbortedWait)
      return err(cancelledBy(operation, waited));
    if (isAborted(signal)) return err(cancelledBy(operation, signal));
    return ok(undefined);
  }
}
