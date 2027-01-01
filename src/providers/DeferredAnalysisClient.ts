import type {
  AnalysisClient,
  RetainedResourceScope,
  ProviderRuntimeLineageSnapshot,
  ProviderRequestActivitySnapshot,
  ProviderCommandCleanup,
} from "../ports/AnalysisProvider.js";
import type { ProviderOperationHealth } from "../domain/providerOperationHealth.js";
import type { EngineCloseReport } from "../domain/engineCloseReport.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  closedAnalysisClientError,
  ProviderAdapterError,
} from "../domain/providerAdapterError.js";
import { err } from "../domain/result.js";
import { AnalysisClientCreation } from "./AnalysisClientCreation.js";

export class DeferredAnalysisClient implements AnalysisClient {
  readonly #creation: AnalysisClientCreation;
  readonly #providerId: string;

  executeIfReady: NonNullable<AnalysisClient["executeIfReady"]> = (
    operation,
    parameters,
    options,
  ) =>
    this.#creation.readyClient?.executeIfReady?.(
      operation,
      parameters,
      options,
    ) ?? Promise.resolve(undefined);

  constructor(
    loadClient: (
      signal: AbortSignal,
      resourceOwner: RetainedResourceScope,
    ) => Promise<AnalysisClient>,
    providerId: string,
  ) {
    this.#creation = new AnalysisClientCreation(providerId, loadClient);
    this.#providerId = providerId;
  }

  execute: AnalysisClient["execute"] = async (
    operation,
    parameters,
    options,
  ) => {
    try {
      const loaded = await this.#creation.acquire(operation, options?.signal);
      if (!loaded.ok) return loaded;
      if (this.#creation.readyClient !== loaded.value)
        return err(closedAnalysisClientError(this.#providerId, operation));
      return await loaded.value.execute(operation, parameters, options);
    } catch (cause: unknown) {
      if (cause instanceof AnalysisError) return err(cause);
      return err(
        new ProviderAdapterError(this.#providerId, operation, {
          cause,
        }),
      );
    }
  };

  prepareAnalysis: NonNullable<AnalysisClient["prepareAnalysis"]> = async (
    options,
  ) => {
    const loaded = await this.#creation.acquire("health", options?.signal);
    if (!loaded.ok) return loaded;
    if (this.#creation.readyClient !== loaded.value)
      return err(closedAnalysisClientError(this.#providerId, "health"));
    if (loaded.value.prepareAnalysis !== undefined)
      return loaded.value.prepareAnalysis(options);
    const health = await loaded.value.execute("health", {}, options);
    return health.ok ? { ok: true as const, value: null } : health;
  };

  sessionResets() {
    return this.#creation.ownedClient?.sessionResets?.() ?? [];
  }

  runtimeLineageSnapshots(): readonly ProviderRuntimeLineageSnapshot[] {
    return this.#creation.ownedClient?.runtimeLineageSnapshots?.() ?? [];
  }

  requestActivitySnapshots(): readonly ProviderRequestActivitySnapshot[] {
    return this.#creation.ownedClient?.requestActivitySnapshots?.() ?? [];
  }

  pendingCommandStops(): readonly ProviderCommandCleanup[] {
    return this.#creation.ownedClient?.pendingCommandStops?.() ?? [];
  }

  reuseReadiness(): "ready" | "blocked" | "unknown" {
    if (!this.#creation.reusable || this.#creation.readyClient === undefined)
      return "blocked";
    return this.#creation.readyClient.reuseReadiness?.() ?? "unknown";
  }

  operationHealthSnapshot(): ProviderOperationHealth | undefined {
    return this.#creation.ownedClient?.operationHealthSnapshot?.();
  }

  unsavedCloseReport(): EngineCloseReport | null {
    return this.#creation.ownedClient?.unsavedCloseReport?.() ?? null;
  }

  close: AnalysisClient["close"] = (options) => this.#creation.close(options);
}
