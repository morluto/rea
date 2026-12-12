import { DEFAULT_JAVASCRIPT_MEMBER_MUTATION_ALLOWANCE } from "../../domain/javascript/javascriptSemanticWorkAllowance.js";
import { resolveJavaScriptSemanticPrecision } from "../../domain/javascript/javascriptSemanticPrecision.js";
import { cancelledBy } from "../../domain/analysisErrorCore.js";
import { err, ok } from "../../domain/result.js";
import type {
  JavaScriptRevokedStaticProjection,
  JavaScriptSourceAnalysisLimits,
  JavaScriptSourceAnalysisPort,
} from "../../domain/javascript/javascriptSourceAnalysis.js";
import {
  isRecoverableJavaScriptWorkerFailure,
  JavaScriptAnalysisWorker,
} from "./JavaScriptAnalysisWorker.js";
import {
  JavaScriptSourceAnalysisCache,
  javaScriptSourceAnalysisCacheKey,
} from "./JavaScriptSourceAnalysisCache.js";
import type { spawnOwnedProviderProcess } from "../../process/ProviderProcess.js";
import { WorkerCleanupRegistry } from "../../process/OwnedWorkerRuntime.js";
import { ArtifactResourceScope } from "../../resources/index.js";

const OPERATION = "analyze_javascript_application";
const isAborted = (signal: AbortSignal | undefined): signal is AbortSignal =>
  signal?.aborted === true;

interface RetainedJavaScriptSourceAnalysis {
  readonly worker: JavaScriptAnalysisWorker;
  readonly limits: JavaScriptSourceAnalysisLimits;
  busy: boolean;
}

const retained = new WeakMap<
  ArtifactResourceScope,
  RetainedJavaScriptSourceAnalysis
>();
const scopeCaches = new WeakMap<
  ArtifactResourceScope,
  JavaScriptSourceAnalysisCache
>();
const closeHookRegistered = new WeakSet<ArtifactResourceScope>();
const workerCleanups = new WeakMap<
  ArtifactResourceScope,
  WorkerCleanupRegistry
>();

const cacheForScope = (
  scope: ArtifactResourceScope,
): JavaScriptSourceAnalysisCache => {
  let cache = scopeCaches.get(scope);
  if (cache === undefined) {
    cache = new JavaScriptSourceAnalysisCache();
    scopeCaches.set(scope, cache);
  }
  return cache;
};

const workerCleanupFor = (
  scope: ArtifactResourceScope,
): WorkerCleanupRegistry => {
  let cleanup = workerCleanups.get(scope);
  if (cleanup === undefined) {
    cleanup = new WorkerCleanupRegistry();
    workerCleanups.set(scope, cleanup);
  }
  return cleanup;
};

export interface JavaScriptSourceAnalysisAcquisition {
  /** Keep a healthy worker until this scope closes. */
  readonly scope?: ArtifactResourceScope;
  /** Test seam. Reuse keeps the process already launched for the scope. */
  readonly launcher?: typeof spawnOwnedProviderProcess;
  /** Test seam. Allow scope source caching even with a custom launcher. */
  readonly reuseCachedSources?: boolean;
}

/** Construct the inert artifact analyzer; resources are acquired on the first source. */
export const createJavaScriptSourceAnalysis = (
  limits: JavaScriptSourceAnalysisLimits,
  sourceCount: number,
  acquisition: JavaScriptSourceAnalysisAcquisition = {},
): Promise<JavaScriptSourceAnalysisPort> => {
  if (acquisition.scope === undefined)
    return Promise.resolve(
      new JavaScriptAnalysisWorker(limits, acquisition.launcher, sourceCount),
    );
  return checkoutJavaScriptSourceAnalysis(
    acquisition.scope,
    limits,
    sourceCount,
    acquisition.launcher,
    acquisition.reuseCachedSources,
  );
};

const checkoutJavaScriptSourceAnalysis = async (
  scope: ArtifactResourceScope,
  limits: JavaScriptSourceAnalysisLimits,
  sourceCount: number,
  launcher: typeof spawnOwnedProviderProcess | undefined,
  reuseCachedSources: boolean | undefined,
): Promise<JavaScriptSourceAnalysisPort> => {
  registerJavaScriptSourceAnalysisClose(scope);
  const useCache = launcher === undefined || reuseCachedSources === true;
  const cache = useCache ? cacheForScope(scope) : undefined;
  const current = retained.get(scope);
  if (current !== undefined && !current.busy) {
    if (
      sameLimits(current.limits, limits) &&
      current.worker.prepareForAnotherAnalysis(sourceCount)
    ) {
      current.busy = true;
      return new ScopeJavaScriptSourceAnalysis(
        scope,
        current.worker,
        limits,
        cache,
      );
    }
    retained.delete(scope);
    try {
      await current.worker.close();
    } catch (cause) {
      // The old process is still alive. Keep it owned and fail this request
      // before another worker is constructed, including on MCP where the
      // analysis result is returned without a later cleanup retry.
      if (retained.get(scope) === undefined) {
        retained.set(scope, {
          worker: current.worker,
          limits: current.limits,
          busy: false,
        });
      } else {
        scope.retain({
          kind: "lease",
          resource: "replaced JavaScript source analyzer",
          lease: { release: () => current.worker.close() },
        });
      }
      throw cause;
    }
  }
  const worker = new JavaScriptAnalysisWorker(
    limits,
    launcher,
    sourceCount,
    workerCleanupFor(scope),
  );
  // A concurrent analysis may have parked another healthy worker while the
  // replaced process was closing. Claim the slot only when it is still empty.
  // This extra process is closed through the port returned below.
  if (retained.get(scope) === undefined)
    retained.set(scope, { worker, limits, busy: true });
  return new ScopeJavaScriptSourceAnalysis(scope, worker, limits, cache);
};

const registerJavaScriptSourceAnalysisClose = (
  scope: ArtifactResourceScope,
): void => {
  if (closeHookRegistered.has(scope)) return;
  closeHookRegistered.add(scope);
  scope.addCloseHook(async () => {
    const current = retained.get(scope);
    const cache = scopeCaches.get(scope);
    let workerError: unknown;
    let workerThrew = false;
    if (current !== undefined) {
      try {
        await current.worker.close();
        if (retained.get(scope) === current) retained.delete(scope);
      } catch (cause) {
        workerError = cause;
        workerThrew = true;
      }
    }
    if (cache !== undefined) {
      await cache.close();
      scopeCaches.delete(scope);
    }
    if (workerThrew) throw workerError;
  });
};

/**
 * Whether a parked worker was built for the same result-affecting choices. Its
 * requests carry the limits it was built with, so every choice that changes a
 * result belongs here, including the member-mutation allowance.
 */
const sameLimits = (
  left: JavaScriptSourceAnalysisLimits,
  right: JavaScriptSourceAnalysisLimits,
): boolean => {
  const leftAllowance =
    left.memberMutationAllowance ??
    DEFAULT_JAVASCRIPT_MEMBER_MUTATION_ALLOWANCE;
  const rightAllowance =
    right.memberMutationAllowance ??
    DEFAULT_JAVASCRIPT_MEMBER_MUTATION_ALLOWANCE;
  if (
    leftAllowance.aliasStates !== rightAllowance.aliasStates ||
    leftAllowance.source !== rightAllowance.source ||
    left.heapMb !== right.heapMb ||
    left.timeoutMs !== right.timeoutMs ||
    left.heapSource !== right.heapSource ||
    left.timeoutSource !== right.timeoutSource
  )
    return false;
  const leftPrecision = resolveJavaScriptSemanticPrecision(
    left.semanticPrecision,
  );
  const rightPrecision = resolveJavaScriptSemanticPrecision(
    right.semanticPrecision,
  );
  return Object.entries(leftPrecision).every(
    ([key, value]) =>
      rightPrecision[key as keyof typeof rightPrecision] === value,
  );
};

/**
 * Park a healthy worker on its scope. The next checkout with the same limits
 * reuses that process; scope close is what actually stops it.
 */
class ScopeJavaScriptSourceAnalysis implements JavaScriptSourceAnalysisPort {
  #failed = false;
  #closed = false;
  #callerIndex = 0;
  readonly #workerToCallerIndex: number[] = [];

  constructor(
    private readonly scope: ArtifactResourceScope,
    private readonly worker: JavaScriptAnalysisWorker,
    private readonly limits: JavaScriptSourceAnalysisLimits,
    private readonly cache: JavaScriptSourceAnalysisCache | undefined,
  ) {}

  async analyze(
    ...args: Parameters<JavaScriptSourceAnalysisPort["analyze"]>
  ): ReturnType<JavaScriptSourceAnalysisPort["analyze"]> {
    const [file, capacity, signal, _onPhase, packageType, purpose] = args;
    const resolvedPurpose = purpose ?? "analysis";
    const callerIndex = this.#callerIndex++;
    const cacheable =
      this.cache !== undefined &&
      (resolvedPurpose === "analysis" ||
        resolvedPurpose === "preload-discovery" ||
        resolvedPurpose === "structure-only") &&
      file.kind === "javascript" &&
      file.text.included;
    let cacheKey: string | undefined;
    if (cacheable && this.cache !== undefined) {
      if (signal?.aborted === true)
        return err({
          error: cancelledBy(OPERATION, signal),
          javascript: null,
          module: null,
          projection: null,
        });
      cacheKey = javaScriptSourceAnalysisCacheKey({
        file,
        capacity,
        limits: this.limits,
        packageType,
        purpose: resolvedPurpose,
      });
      const cached = await this.cache.get(cacheKey, signal);
      if (isAborted(signal))
        return err({
          error: cancelledBy(OPERATION, signal),
          javascript: null,
          module: null,
          projection: null,
        });
      if (cached !== undefined) return ok(cached);
    }

    this.#workerToCallerIndex.push(callerIndex);
    const result = await this.worker.analyze(...args);
    // canReuse still checks the process before parking.
    if (
      !result.ok &&
      !isRecoverableJavaScriptWorkerFailure(resolvedPurpose, result)
    )
      this.#failed = true;

    const remapRevoked = (
      revoked: readonly JavaScriptRevokedStaticProjection[] | undefined,
    ): readonly JavaScriptRevokedStaticProjection[] | undefined =>
      revoked?.map((entry) => ({
        ...entry,
        sourceIndex:
          this.#workerToCallerIndex[entry.sourceIndex] ?? entry.sourceIndex,
      }));

    if (result.ok) {
      const remappedRevoked = remapRevoked(
        result.value.revokedStaticProjections,
      );
      if (
        cacheable &&
        cacheKey !== undefined &&
        this.cache !== undefined &&
        result.value.applicationProjectionFailure === undefined &&
        (remappedRevoked?.length ?? 0) === 0
      )
        await this.cache.set(cacheKey, result.value);
      return remappedRevoked === undefined
        ? result
        : ok({ ...result.value, revokedStaticProjections: remappedRevoked });
    }
    const remappedErrorRevoked = remapRevoked(
      result.error.revokedStaticProjections,
    );
    return remappedErrorRevoked === undefined
      ? result
      : err({
          ...result.error,
          revokedStaticProjections: remappedErrorRevoked,
        });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      const current = retained.get(this.scope);
      if (
        current?.worker === this.worker &&
        !this.#failed &&
        this.worker.canReuse()
      ) {
        current.busy = false;
        return;
      }
      // Release the scope's ownership only after the process stopped; a
      // failed close stays owned by the scope's close hook.
      await this.worker.close();
      if (
        current?.worker === this.worker &&
        retained.get(this.scope) === current
      )
        retained.delete(this.scope);
    } catch (cause) {
      this.#closed = false;
      throw cause;
    }
  }
}
