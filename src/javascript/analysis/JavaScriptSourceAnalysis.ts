import { DEFAULT_JAVASCRIPT_MEMBER_MUTATION_ALLOWANCE } from "../../domain/javascript/javascriptSemanticWorkAllowance.js";
import { resolveJavaScriptSemanticPrecision } from "../../domain/javascript/javascriptSemanticPrecision.js";
import { cancelledBy } from "../../domain/analysisErrorCore.js";
import { err, ok } from "../../domain/result.js";
import type {
  JavaScriptSourceAnalysisLimits,
  JavaScriptAnalyzedSource,
  JavaScriptSourceProjectionLimits,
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
  readonly scope?: ArtifactResourceScope;
  readonly launcher?: typeof spawnOwnedProviderProcess;
  readonly reuseCachedSources?: boolean;
}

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
    if (current === undefined) return;
    await current.worker.close();
    if (retained.get(scope) === current) retained.delete(scope);
  });
  scope.addCloseHook(async () => {
    const cache = scopeCaches.get(scope);
    if (cache === undefined) return;
    await cache.close();
    if (scopeCaches.get(scope) === cache) scopeCaches.delete(scope);
  });
};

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

class ScopeJavaScriptSourceAnalysis implements JavaScriptSourceAnalysisPort {
  #failed = false;
  #closed = false;

  constructor(
    private readonly scope: ArtifactResourceScope,
    private readonly worker: JavaScriptAnalysisWorker,
    private readonly limits: JavaScriptSourceAnalysisLimits,
    private readonly cache: JavaScriptSourceAnalysisCache | undefined,
  ) {}

  async analyze(
    ...args: Parameters<JavaScriptSourceAnalysisPort["analyze"]>
  ): ReturnType<JavaScriptSourceAnalysisPort["analyze"]> {
    const [
      file,
      capacity,
      signal,
      onPhase,
      packageType,
      purpose,
      prepareProjection,
    ] = args;
    const resolvedPurpose = purpose ?? "analysis";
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
      const meta = this.cache.peek(cacheKey);
      if (meta !== undefined) {
        const cache = this.cache;
        const key = cacheKey;
        const admitted = await this.worker.admitCachedSource(
          file,
          resolvedPurpose,
          meta,
          () => cache.get(key, signal),
          signal,
          prepareProjection,
        );
        if (admitted !== undefined) {
          if (
            !admitted.ok &&
            !isRecoverableJavaScriptWorkerFailure(resolvedPurpose, admitted)
          )
            this.#failed = true;
          return admitted;
        }
      }
    }

    let canonicalProjection: JavaScriptAnalyzedSource["projection"] | undefined;
    let reusableProjection = true;
    const prepare =
      prepareProjection === undefined
        ? undefined
        : {
            capacity: prepareProjection.capacity,
            prepare: (
              projection: NonNullable<JavaScriptAnalyzedSource["projection"]>,
              sourceLimits?: JavaScriptSourceProjectionLimits,
            ) => {
              if (sourceLimits === undefined) canonicalProjection = projection;
              else reusableProjection = false;
              return prepareProjection.prepare(projection, sourceLimits);
            },
          };
    const result = await this.worker.analyze(
      file,
      capacity,
      signal,
      onPhase,
      packageType,
      purpose,
      prepare,
    );
    if (
      !result.ok &&
      !isRecoverableJavaScriptWorkerFailure(resolvedPurpose, result)
    )
      this.#failed = true;

    if (
      result.ok &&
      cacheable &&
      reusableProjection &&
      cacheKey !== undefined &&
      this.cache !== undefined &&
      result.value.applicationProjectionFailure === undefined &&
      (result.value.revokedStaticProjections?.length ?? 0) === 0
    )
      await this.cache.set(
        cacheKey,
        canonicalProjection === undefined
          ? result.value
          : { ...result.value, projection: canonicalProjection },
        this.worker.lastTransferMetrics,
      );
    return result;
  }

  settleGraphRetention(
    retainedProjection: Parameters<
      JavaScriptAnalysisWorker["settleGraphRetention"]
    >[0],
  ): void {
    this.worker.settleGraphRetention(retainedProjection);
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
