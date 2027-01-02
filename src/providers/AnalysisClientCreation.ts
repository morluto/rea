import {
  isAborted,
  AnalysisCancelledError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { analysisClientFailureForOperation } from "./AnalysisClientFailure.js";
import {
  ArtifactResourceScope,
  ArtifactReaderFailure,
  bindArtifactFileCleanup,
  AnalysisCleanupLease,
} from "../resources/index.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type {
  AnalysisClient,
  RetainedResourceScope,
} from "../ports/AnalysisProvider.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  closedAnalysisClientError,
  ProviderAdapterError,
} from "../domain/providerAdapterError.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { err, ok, type Result } from "../domain/result.js";
import { SharedStartupAttempt } from "../process/SharedStartupAttempt.js";
import { AbortedWait, waitForAbortable } from "../process/AbortablePromise.js";
import { closeAnalysisClient } from "./AnalysisClientCleanup.js";
import {
  retainCloseOutcome,
  type EngineCloseReport,
} from "../domain/engineCloseReport.js";

type ClientOperation = "create_analysis_client" | "close_binary";

interface ClientLease {
  readonly client: AnalysisClient;
  readonly lease: AnalysisCleanupLease;
  report?: EngineCloseReport | null;
  confirmedFailure?: AnalysisError | undefined;
  failure?: AnalysisError;
}

export class AnalysisClientCreation {
  readonly #inspectionResources = new ArtifactResourceScope();
  readonly #inspectionOwner = this.#inspectionResources.forCloseOwners();
  #attempt:
    | SharedStartupAttempt<Result<AnalysisClient, AnalysisError>>
    | undefined;
  #client: AnalysisClient | undefined;
  #failure: AnalysisError | undefined;
  #closed = false;
  #clientLease: ClientLease | undefined;
  #closing:
    | Promise<Result<EngineCloseReport | null, AnalysisError>>
    | undefined;
  #closeOptions: Parameters<AnalysisClient["close"]>[0];

  constructor(
    private readonly providerId: string,
    private readonly create: (
      signal: AbortSignal,
      resourceOwner: RetainedResourceScope,
    ) => Promise<AnalysisClient>,
  ) {}

  get ownedClient(): AnalysisClient | undefined {
    return this.#client;
  }
  get readyClient(): AnalysisClient | undefined {
    return this.#closed ||
      this.#attempt !== undefined ||
      this.#failure !== undefined
      ? undefined
      : this.#client;
  }
  get reusable(): boolean {
    return (
      !this.#closed &&
      this.#attempt === undefined &&
      this.#failure === undefined &&
      !this.#clientReleased()
    );
  }

  #clientReleased(): boolean {
    const entry = this.#clientLease;
    return (
      entry !== undefined &&
      (entry.lease.released ||
        (entry.failure !== undefined && !entry.failure.cleanupIncomplete))
    );
  }
  async acquire(
    operation: string,
    signal?: AbortSignal,
  ): Promise<Result<AnalysisClient, AnalysisError>> {
    if (isAborted(signal)) return err(cancelledBy(operation, signal));
    if (this.#closed)
      return err(closedAnalysisClientError(this.providerId, operation));
    if (this.#failure?.cleanupIncomplete)
      return err(
        analysisClientFailureForOperation(
          this.#failure,
          this.providerId,
          operation,
        ),
      );
    const ready = this.readyClient;
    if (ready !== undefined && !this.#clientReleased()) return ok(ready);
    if (this.#clientReleased()) {
      this.#client = undefined;
      this.#clientLease = undefined;
    }
    let attempt = this.#attempt;
    const draining = isAborted(attempt?.signal);
    if (attempt === undefined) {
      this.#failure = undefined;
      attempt = new SharedStartupAttempt((ownerSignal) =>
        Promise.resolve().then(() => this.#createOwned(ownerSignal)),
      );
      const owned = attempt;
      this.#attempt = owned;
      void owned.promise.then((result) => {
        if (this.#attempt !== owned) return;
        if (!result.ok) this.#failure = result.error;
        this.#attempt = undefined;
      });
    }
    const waited = await attempt.wait(signal);
    if (waited.status === "cancelled")
      return err(cancelledBy(operation, carriedReason(waited.reason)));
    if (
      draining &&
      !isAborted(signal) &&
      !waited.value.ok &&
      waited.value.error instanceof AnalysisCancelledError &&
      !waited.value.error.cleanupIncomplete &&
      waited.value.error.cause === attempt.signal.reason
    )
      return this.acquire(operation, signal);
    if (!waited.value.ok)
      return err(
        analysisClientFailureForOperation(
          waited.value.error,
          this.providerId,
          operation,
        ),
      );
    if (isAborted(signal)) return err(cancelledBy(operation, signal));
    return waited.value;
  }

  async #createOwned(
    signal: AbortSignal,
  ): Promise<Result<AnalysisClient, AnalysisError>> {
    const operation = "create_analysis_client";
    if (isAborted(signal)) return err(cancelledBy(operation, signal));
    let primary: AnalysisError | undefined;
    try {
      this.#client = await this.create(signal, this.#inspectionOwner);
    } catch (cause: unknown) {
      primary =
        cause instanceof AnalysisError
          ? cause
          : new ProviderAdapterError(this.providerId, operation, { cause });
    }
    const inspections = await this.#cleanupInspectionResources(
      operation,
      signal,
    );
    if (isAborted(signal) && primary === undefined)
      primary = cancelledBy(operation, signal);
    if (
      !inspections.ok &&
      !(inspections.error instanceof AnalysisCancelledError)
    )
      primary =
        primary === undefined
          ? inspections.error
          : analysisErrorWithCleanupDependencies(
              primary,
              inspections.error,
              operation,
            );
    if (primary !== undefined) {
      const closed = await this.#releaseClient(operation);
      return err(
        closed.ok
          ? primary
          : analysisErrorWithCleanupDependencies(
              primary,
              closed.error,
              operation,
            ),
      );
    }
    if (this.#client === undefined)
      throw new Error("Client creation completed without a client");
    return ok(this.#client);
  }

  async #cleanupInspectionResources(
    operation: ClientOperation,
    signal?: AbortSignal,
  ): Promise<Result<null, AnalysisError>> {
    try {
      if (operation === "close_binary") await this.#inspectionResources.close();
      else {
        const cleaned = await waitForAbortable(
          this.#inspectionResources.retryCleanup(),
          signal,
        );
        if (cleaned instanceof AbortedWait)
          return err(cancelledBy(operation, cleaned));
      }
      return ok(null);
    } catch (cause: unknown) {
      const observation = ArtifactReaderFailure.cleanupObservation(
        cause,
        "client prerequisite resources",
      );
      const failure = new ProviderCleanupError(
        this.providerId,
        observation.resources,
        { reason: observation.reason },
        { cause, operation },
      );
      bindArtifactFileCleanup(cause, failure);
      return err(failure);
    }
  }

  close(
    options?: Parameters<AnalysisClient["close"]>[0],
  ): Promise<Result<EngineCloseReport | null, AnalysisError>> {
    this.#closed = true;
    this.#closeOptions = options;
    this.#attempt?.close();
    this.#closing ??= Promise.resolve()
      .then(async () => {
        await this.#attempt?.promise;
        const operation = "close_binary";
        const inspections = await this.#cleanupInspectionResources(operation);
        const closed = await this.#releaseClient(operation);
        let failure = closed.ok ? undefined : closed.error;
        if (!inspections.ok)
          failure =
            failure === undefined
              ? inspections.error
              : analysisErrorWithCleanupDependencies(
                  failure,
                  inspections.error,
                  operation,
                );
        if (this.#failure?.cleanupIncomplete)
          failure =
            failure === undefined
              ? analysisClientFailureForOperation(
                  this.#failure,
                  this.providerId,
                  operation,
                )
              : analysisErrorWithCleanupDependencies(
                  failure,
                  this.#failure,
                  operation,
                );
        return failure === undefined
          ? closed
          : err(retainCloseOutcome(failure, closed));
      })
      .finally(() => {
        this.#closing = undefined;
      });
    return this.#closing;
  }

  async #releaseClient(
    operation: ClientOperation,
  ): Promise<Result<EngineCloseReport | null, AnalysisError>> {
    if (this.#client === undefined) return ok(null);
    const client = this.#client;
    if (this.#clientLease?.client !== client) this.#clientLease = undefined;
    if (this.#clientLease === undefined) {
      const created: ClientLease = {
        client,
        lease: new AnalysisCleanupLease(async () => {
          const result = await closeAnalysisClient(
            client,
            this.providerId,
            this.#closeOptions,
          );
          if (result.ok) {
            created.report = result.value;
            return;
          }
          if (result.error.carriesCleanup && !result.error.cleanupIncomplete) {
            created.confirmedFailure = result.error;
            return;
          }
          throw result.error;
        }),
      };
      this.#clientLease = created;
    }
    const entry = this.#clientLease;
    const clientLease = entry.lease;
    try {
      await clientLease.release();
      const confirmed = entry.confirmedFailure;
      entry.confirmedFailure = undefined;
      if (confirmed !== undefined) return err(confirmed);
      const report = entry.report ?? null;
      entry.report = null;
      return ok(report);
    } catch (cause: unknown) {
      const failure = new ProviderCleanupError(
        this.providerId,
        cause instanceof AnalysisError && cause.cleanupResources.length > 0
          ? cause.cleanupResources
          : ["provider-client"],
        {
          reason: "Close must confirm release of the retained provider client",
          ...(cause instanceof AnalysisError
            ? { client_close_failure: projectAnalysisError(cause) }
            : {}),
        },
        {
          cause,
          operation,
          ...(cause instanceof ProviderAdapterError &&
          cause.remediationAction !== undefined
            ? { remediationAction: cause.remediationAction }
            : {}),
          ...(cause instanceof AnalysisError && cause.limit !== undefined
            ? { limit: cause.limit }
            : {}),
        },
      );
      if (cause instanceof AnalysisError && cause.hasCleanupOwner) {
        failure.bindCleanupResourceOwner({
          get cleanupResources() {
            return clientLease.released || !cause.cleanupIncomplete
              ? []
              : cause.cleanupResources;
          },
        });
        failure.bindCleanupReleaseClaim({
          get cleanupReleased() {
            return !cause.cleanupIncomplete;
          },
        });
      } else {
        failure.bindCleanupResourceOwner(clientLease);
      }
      clientLease.bindCleanupError(failure);
      entry.failure = failure;
      return err(
        cause instanceof AnalysisError
          ? retainCloseOutcome(failure, err(cause))
          : failure,
      );
    }
  }
}
