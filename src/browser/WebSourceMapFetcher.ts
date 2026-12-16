import { addAbortListener } from "node:events";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import * as t from "@babel/types";
import { createHash } from "node:crypto";
import { decodeValidatedSourceMapLeaves } from "../domain/decodedSourceMap.js";

import { sanitizeBrowserUrl } from "../domain/browserObservation.js";
import {
  AnalysisCancelledError,
  isAborted,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../domain/result.js";
import { isUrlLikeModuleSpecifier } from "../domain/webBundleAnalyzerAst.js";
import {
  stringValue,
  unwrapJavaScriptExpression,
} from "../domain/javascript/javascriptAstValues.js";
import { analyzeParsedJavaScriptReferences } from "../domain/javascript/javascriptSemanticAnalysis.js";
import { traverseJavaScriptAst } from "../domain/javascript/javascriptSemanticTraversal.js";
import {
  isTypeScriptSourcePath,
  parseJavaScriptSource,
} from "../domain/javascript/javascriptSourceParser.js";
import {
  semanticStaticModuleSource,
  semanticImportEqualsSpecifier,
} from "../domain/javascript/javascriptModuleDeclaration.js";
import type {
  AnalyzeWebBundleInput,
  WebSourceMapItem,
  WebSourceMaps,
  WebSourceMapFetchPartialObservation,
} from "../domain/webBundleAnalysis.js";
import {
  webSourceMapsSchema,
  DEFAULT_SOURCE_MAP_FETCH_TIMEOUT_MS,
} from "../domain/webBundleAnalysis.js";
import {
  createWebTextArtifact,
  type WebTextArtifact,
} from "../domain/webContentArtifact.js";
import { safeParseJson } from "../domain/safeJson.js";
import { sourceMapJsonText } from "../domain/sourceMapEnvelope.js";
import { resolveJavaScriptSourceMapUrl } from "../domain/javascript/javascriptSourceMapPaths.js";
import { jsonByteLength } from "../domain/jsonSerialization.js";
import {
  inspectSourceMapValue,
  isSourceMapLimit,
  isSourceMapSectionOverlap,
  sourceMapLimitFailure,
  type SourceMapLeaf,
} from "../domain/sourceMapFormat.js";
import {
  malformedInput,
  type ParseFailureError,
} from "../domain/parseFailure.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import { selectedBrowserDeadlineMs } from "../domain/browserDeadline.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { AnalysisCleanupRelease } from "../domain/analysisCleanupRelease.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import {
  analysisErrorWithCleanupDependencies,
  providerCleanupErrorFromFailures,
} from "../domain/analysisErrorCleanup.js";
import {
  selectedSourceMapLimits,
  sourceMapLimitRecovery,
  type SourceMapLimits,
} from "../domain/sourceMapLimits.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

export interface WebSourceMapRequest {
  readonly scriptKey: string;
  readonly declaredUrl: string;
  readonly fetchUrl: string;
}

interface SourceMapFetchHost {
  readonly fetch: typeof fetch;
}

// Source maps are normally fetched as a small part of a larger inspection.
// Bound a stalled server to 30 seconds and bound raw map input retained for
// parsing to 64 MiB per inspection. Both limits apply at the network boundary;
// hitting either produces an explicit fetch_failed item, never truncated data.
const SOURCE_MAP_FETCH_TIMEOUT_MS = DEFAULT_SOURCE_MAP_FETCH_TIMEOUT_MS;

const sourceMapFetchDeadlineLimitation = (timeoutMs: number): string =>
  `Source-map fetch exceeded its ${String(timeoutMs)} ms source_map_fetch_timeout_ms deadline (fetch_failed). This is an item limitation, not a thrown analysis timeout, and not the source-map decode deadline. Response, representation and decoder budgets are independent source_map_limits fields.`;
const SOURCE_MAP_FAILURE_LIMITATION_RESERVE = 512;
const SOURCE_MAP_COLLECTION_ENVELOPE_RESERVE = 1_024;

type ParsedSourceMapItem = Extract<
  WebSourceMapItem,
  { status: "included" | "partial" }
>;
type ResponseIdentity = {
  readonly sha256: string;
  readonly bytes: number;
  readonly representation: "fetch-response-body-bytes";
};
type FailedSourceMapStatus = "fetch_failed" | "invalid" | "policy_filtered";
interface SourceMapCollectionBudget {
  records: number;
  expandedBytes: number;
  resolvedSourceBytes: number;
  readonly limits: SourceMapLimits;
}
interface SourceMapDecodeContext {
  readonly signal: AbortSignal | undefined;
  readonly deadlineAt: number;
  readonly deadlineLimitation: string;
  readonly budget: SourceMapCollectionBudget;
}

/** Fetch and validate approved source maps without browser credentials. */
export const fetchWebSourceMaps = async (
  requests: readonly WebSourceMapRequest[],
  input: AnalyzeWebBundleInput,
  signal?: AbortSignal,
  host: SourceMapFetchHost = { fetch: globalThis.fetch },
): Promise<Result<WebSourceMaps, AnalysisError>> => {
  if (isAborted(signal)) return err(cancelledBy("analyze_web_bundle", signal));
  if (requests.length === 0)
    return ok(
      webSourceMapsSchema.parse({
        status: "not_requested",
        requested: 0,
        processed: 0,
        items: [],
      }),
    );
  const limits = selectedSourceMapLimits(input.source_map_limits);
  const items: WebSourceMapItem[] = [];
  const operationController = new AbortController();
  const fetchTimeoutMs = selectedBrowserDeadlineMs(
    input.source_map_fetch_timeout_ms,
    SOURCE_MAP_FETCH_TIMEOUT_MS,
  );
  const fetchDeadlineLimitation =
    sourceMapFetchDeadlineLimitation(fetchTimeoutMs);
  const timeout = setTimeout(
    () =>
      operationController.abort(
        new SourceMapDeadlineError(fetchDeadlineLimitation),
      ),
    fetchTimeoutMs,
  );
  const callerAbort = new SourceMapCallerAbort();
  const abortFromCaller = (): void => {
    callerAbort.reason = signal?.reason;
    operationController.abort(callerAbort);
  };
  const subscription = signal && addAbortListener(signal, abortFromCaller);
  const operationSignal = operationController.signal;
  const deadlineAt = performance.now() + fetchTimeoutMs;
  const budget = {
    retainedBytes: 0,
    deadlineAt,
    deadlineLimitation: fetchDeadlineLimitation,
    decodedRecords: {
      records: 0,
      expandedBytes: SOURCE_MAP_COLLECTION_ENVELOPE_RESERVE,
      resolvedSourceBytes: 0,
      limits,
    },
  };
  let limitation: string | undefined;
  const completedMaps = (): WebSourceMaps => {
    const unprocessed = requests.length - items.length;
    const stoppedLimitation =
      unprocessed === 0
        ? undefined
        : `Source-map acquisition stopped with ${String(unprocessed)} requested map${unprocessed === 1 ? "" : "s"} unprocessed; their results are unknown.`;
    const retainedLimitation = [limitation, stoppedLimitation]
      .filter((value) => value !== undefined)
      .join(" ");
    return webSourceMapsSchema.parse({
      status: sourceMapsStatus(
        items,
        unprocessed > 0 || limitation !== undefined,
      ),
      requested: requests.length,
      processed: items.length,
      items,
      ...(retainedLimitation.length === 0
        ? {}
        : { limitation: retainedLimitation }),
    });
  };
  const retainCompleted = (error: AnalysisError): AnalysisError =>
    error.retainPartialObservation({
      kind: "web-source-map-fetch",
      source_maps: completedMaps(),
    } satisfies WebSourceMapFetchPartialObservation);
  // Responses are fetched with bounded lookahead, but every budget is still
  // consumed in request order, so inclusion and limitations stay deterministic.
  // One response ahead, started when the current body is read: the next
  // fetch overlaps this map's decode, while redirect chains and
  // host-observable request order stay sequential.
  const prefetches = new Map<number, Promise<PrefetchedSourceMap>>();
  const startPrefetch = (index: number): void => {
    if (index >= requests.length || prefetches.has(index)) return;
    if (operationSignal.aborted || performance.now() >= deadlineAt) return;
    const request = requests[index]!;
    if (!approvedUrl(request.fetchUrl, input.allowed_origins)) return;
    prefetches.set(
      index,
      prefetchSourceMap(request, input, operationSignal, host),
    );
  };
  let outcome: Result<WebSourceMaps, AnalysisError> | undefined;
  try {
    for (const [index, request] of requests.entries()) {
      // A started prefetch carries retained-cleanup ownership; admitting it
      // through fetchOne surfaces that cleanup instead of dropping it.
      if (signal?.aborted === true && !prefetches.has(index))
        throw signal.reason;
      const reservation = sourceMapFailureReservation(request) + 1;
      if (
        reservation >
        limits.outputBytes - budget.decodedRecords.expandedBytes
      ) {
        limitation = sourceMapOutputLimitation(
          requests.length - items.length,
          limits,
        );
        break;
      }
      const expandedBytesBeforeItem = budget.decodedRecords.expandedBytes;
      budget.decodedRecords.expandedBytes += reservation;
      if (
        (operationSignal.aborted || performance.now() >= deadlineAt) &&
        !prefetches.has(index)
      ) {
        items.push(
          emptySourceMapItem(request, "fetch_failed", fetchDeadlineLimitation),
        );
        continue;
      }
      startPrefetch(index);
      const prefetched = prefetches.has(index)
        ? await prefetches.get(index)
        : undefined;
      const item = await fetchOne(
        request,
        input,
        operationSignal,
        host,
        budget,
        prefetched,
        () => {
          // Start the next fetch only while its failure reservation still
          // fits; a fetch whose result could never be admitted is not started.
          const next = requests[index + 1];
          if (
            next !== undefined &&
            sourceMapFailureReservation(next) + 1 <=
              limits.outputBytes - budget.decodedRecords.expandedBytes
          )
            startPrefetch(index + 1);
        },
      );
      if (item.status !== "included" && item.status !== "partial") {
        const failureBytes = jsonByteLength(item) + 1;
        if (failureBytes > limits.outputBytes - expandedBytesBeforeItem) {
          limitation = sourceMapOutputLimitation(
            requests.length - items.length,
            limits,
          );
          break;
        }
        budget.decodedRecords.expandedBytes =
          expandedBytesBeforeItem + failureBytes;
      }
      items.push(item);
    }
  } catch (cause: unknown) {
    if (
      signal?.aborted === true &&
      (cause === signal.reason || cause === callerAbort)
    )
      outcome = err(retainCompleted(cancelledBy("analyze_web_bundle", signal)));
    else if (cause instanceof AnalysisError) {
      if (
        signal?.aborted === true &&
        cause.cause !== signal.reason &&
        !cause.secondaryFailures.some(
          (failure) =>
            failure instanceof AnalysisCancelledError &&
            failure.cause === signal.reason,
        )
      )
        cause.retainSecondaryFailure(cancelledBy("analyze_web_bundle", signal));
      outcome = err(retainCompleted(cause));
    } else if (signal?.aborted === true)
      outcome = err(
        retainCompleted(
          new ProviderAdapterError("rea-cdp-browser", "analyze_web_bundle", {
            cause,
          }).retainSecondaryFailure(cancelledBy("analyze_web_bundle", signal)),
        ),
      );
    else if (isSourceMapLimit(cause))
      limitation = sourceMapOutputLimitation(
        requests.length - items.length,
        limits,
      );
    else throw cause;
  } finally {
    // Abort first so started-but-unadmitted fetches lose their deadline and
    // caller-abort coverage before those controls are removed.
    if (prefetches.size > 0)
      operationController.abort(
        new Error("Source-map operation finished before admission."),
      );
    clearTimeout(timeout);
    subscription?.[Symbol.dispose]();
  }
  if (outcome === undefined)
    outcome =
      signal?.aborted === true
        ? err(retainCompleted(cancelledBy("analyze_web_bundle", signal)))
        : ok(
            webSourceMapsSchema.parse({
              status: sourceMapsStatus(items, limitation !== undefined),
              requested: requests.length,
              processed: items.length,
              items,
              ...(limitation === undefined ? {} : { limitation }),
            }),
          );
  // Lookahead can start maps that admission never consumes. Await each one
  // and fold its cleanup into the result; a secondary note does not keep
  // that map's remaining resources on the error the caller sees.
  const siblingCleanups: AnalysisError[] = [];
  for (const pending of prefetches.values()) {
    try {
      const cleanup = await settleUnadmittedPrefetch(
        await pending,
        operationSignal,
      );
      if (cleanup !== undefined) siblingCleanups.push(cleanup);
    } catch (cause: unknown) {
      const cleanup = await cleanupFromRejectedPrefetch(cause);
      if (cleanup === undefined) throw cause;
      siblingCleanups.push(cleanup);
    }
  }
  const merged = mergeSiblingCleanup(outcome, siblingCleanups, retainCompleted);
  // The caller listener is gone before this wait. A cancel that arrives while
  // an unused response is released must still win, without dropping a failure
  // or cleanup owner that the wait already recorded.
  if (signal?.aborted !== true) return merged;
  const cancellation = cancelledBy("analyze_web_bundle", signal);
  retainCompleted(cancellation);
  if (merged.ok) return err(cancellation);
  return err(analysisErrorWithCancellation(merged.error, cancellation));
};

const SOURCE_MAP_OPERATION = "analyze_web_bundle";

/** One event-loop turn, so a cooperative cancel is visible without blocking on a host that ignores abort. */
const nextEventTurn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

const observeCleanupSettlement = (settled: Promise<void>): Promise<void> =>
  Promise.race([
    settled.then(
      () => undefined,
      () => undefined,
    ),
    nextEventTurn(),
  ]);

const ownedCleanup = (failure: AnalysisError): AnalysisError | undefined =>
  failure.cleanupIncomplete ? failure : undefined;

const siblingCleanupFailure = (
  cleanups: readonly AnalysisError[],
): AnalysisError =>
  cleanups.length === 1
    ? cleanups[0]!
    : providerCleanupErrorFromFailures(
        "rea-cdp-browser",
        cleanups,
        {
          reason:
            "Source-map lookahead left cleanup owned by maps that were not admitted.",
        },
        { operation: SOURCE_MAP_OPERATION },
      );

/**
 * Keep every unadmitted map's live cleanup on the caller's result.
 * `analysisErrorWithCleanupDependencies` unions remaining resources and
 * stays incomplete until each owner releases; a successful admission keeps
 * its maps and reports only the cleanup that is still owned.
 */
const mergeSiblingCleanup = (
  current: Result<WebSourceMaps, AnalysisError>,
  cleanups: readonly AnalysisError[],
  retain: (error: AnalysisError) => AnalysisError,
): Result<WebSourceMaps, AnalysisError> => {
  if (cleanups.length === 0) return current;
  if (current.ok)
    return err(
      retain(
        providerCleanupErrorFromFailures(
          "rea-cdp-browser",
          cleanups,
          {
            reason:
              "Source-map lookahead left cleanup owned by maps that were not admitted.",
          },
          { operation: SOURCE_MAP_OPERATION },
        ),
      ),
    );
  return err(
    analysisErrorWithCleanupDependencies(
      current.error,
      siblingCleanupFailure(cleanups),
      SOURCE_MAP_OPERATION,
    ),
  );
};

const releaseUnreadPrefetch = async (
  response: Response,
  resource: string,
  signal: AbortSignal,
): Promise<AnalysisError | undefined> => {
  if (response.body === null) return undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = response.body.getReader();
  } catch (cause: unknown) {
    return new ProviderCleanupError(
      "rea-cdp-browser",
      [resource],
      {
        reason: "Unread source-map response could not be admitted for cleanup.",
      },
      { operation: SOURCE_MAP_OPERATION, cause },
    );
  }
  const cleanup = new SourceMapResponseCleanup(
    reader,
    response.body,
    new Error("Source-map fetch was not admitted."),
    resource,
    signal,
    new Error("Source-map fetch was not admitted."),
  );
  await observeCleanupSettlement(cleanup.completion);
  return ownedCleanup(cleanup.failure);
};

/** Await one started map that admission did not consume, and return cleanup that is still owned. */
const settleUnadmittedPrefetch = async (
  prefetched: PrefetchedSourceMap,
  signal: AbortSignal,
): Promise<AnalysisError | undefined> => {
  if (prefetched.consumed) return undefined;
  if (prefetched.failure instanceof SourceMapPendingFetch) {
    await observeCleanupSettlement(prefetched.failure.settled);
    return ownedCleanup(prefetched.failure.failure);
  }
  if (prefetched.failure instanceof SourceMapResponseCleanup) {
    await observeCleanupSettlement(prefetched.failure.completion);
    return ownedCleanup(prefetched.failure.failure);
  }
  if (prefetched.failure instanceof AnalysisError)
    return ownedCleanup(prefetched.failure);
  if (prefetched.fetched === undefined) return undefined;
  return releaseUnreadPrefetch(
    prefetched.fetched.response,
    prefetched.fetched.fetchedUrl,
    signal,
  );
};

const cleanupFromRejectedPrefetch = async (
  cause: unknown,
): Promise<AnalysisError | undefined> => {
  if (cause instanceof SourceMapPendingFetch) {
    await observeCleanupSettlement(cause.settled);
    return ownedCleanup(cause.failure);
  }
  if (cause instanceof SourceMapResponseCleanup) {
    await observeCleanupSettlement(cause.completion);
    return ownedCleanup(cause.failure);
  }
  if (cause instanceof AnalysisError) return ownedCleanup(cause);
  return undefined;
};

const sourceMapOutputLimitation = (
  unprocessed: number,
  limits: SourceMapLimits,
): string =>
  `source-map output budget could not retain results for ${String(unprocessed)} requested map${unprocessed === 1 ? "" : "s"}. their results are unknown. ${sourceMapLimitRecovery("output_bytes", limits.outputBytes)}`;

const sourceMapsStatus = (
  items: readonly WebSourceMapItem[],
  omitted: boolean,
): WebSourceMaps["status"] => {
  const retained = items.filter(
    ({ status }) => status === "included" || status === "partial",
  ).length;
  if (items.length === 0 || retained === 0) return "unavailable";
  if (omitted) return "partial";
  return retained === items.length &&
    !items.some(({ status }) => status === "partial")
    ? "included"
    : "partial";
};

class SourceMapDeadlineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceMapDeadlineError";
  }
}

/** Truthy transport reason prevents Fetch from substituting falsy caller reasons. */
class SourceMapCallerAbort extends Error {
  reason: unknown;
  constructor() {
    super("Source-map fetch cancelled by caller");
  }
}

const sourceMapCallerReason = (value: unknown): unknown =>
  value instanceof SourceMapCallerAbort ? value.reason : value;

const sourceMapSizeLimitError = (
  maxBytes: number,
): ParseFailureError<"limit"> =>
  sourceMapLimitFailure(
    "Source-map response exceeded its retained budget.",
    "fetch_bytes",
    maxBytes,
  );

const isSourceMapSizeLimitError = (
  cause: unknown,
): cause is ParseFailureError<"limit"> =>
  isSourceMapLimit(cause) && cause.failure.limit.name === "fetch_bytes";

class SourceMapRedirectLocationError extends Error {
  constructor(url: string, location: string) {
    super(
      `Source-map redirect from ${JSON.stringify(url)} supplied an invalid Location URL: ${JSON.stringify(location)}.`,
    );
    this.name = "SourceMapRedirectLocationError";
  }
}

/** Own the original cancellation promise; cancelling a closed reader cannot retry it. */
class SourceMapResponseCleanup extends Error {
  readonly failure: AnalysisError;
  readonly completion: Promise<void>;
  #resource: { url: string; body: ReadableStream<Uint8Array> } | undefined;
  /** Confirmed once the reader's cancellation completes and its lock is released. */
  readonly #released = new AnalysisCleanupRelease();

  get cleanupResources(): readonly string[] {
    return this.#resource === undefined ? [] : [this.#resource.url];
  }

  constructor(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    body: ReadableStream<Uint8Array>,
    primary: unknown,
    resource: string,
    signal: AbortSignal | undefined,
    cancelReason: unknown,
  ) {
    super("Source-map response cleanup", { cause: primary });
    this.#resource = { url: resource, body };
    let reason = "Source-map response cancellation is pending.";
    const cause = sourceMapCallerReason(primary);
    const cleanup = {
      get reason() {
        return reason;
      },
      resources: [resource],
    };
    this.failure =
      signal?.aborted === true &&
      primary === signal.reason &&
      !(primary instanceof SourceMapDeadlineError)
        ? cancelledBy("analyze_web_bundle", carriedReason(cause), { cleanup })
        : new ProviderAdapterError("rea-cdp-browser", "analyze_web_bundle", {
            cause,
            cleanup,
            userMessage: errorMessage(cause),
          });
    this.#released.bind(this.failure.bindCleanupResourceOwner(this));
    const failed = (cause: unknown): void => {
      reason = `Source-map response cancellation failed: ${errorMessage(cause)}`;
      this.failure.retainSecondaryFailure(
        new ProviderCleanupError(
          "rea-cdp-browser",
          [resource],
          { reason },
          { operation: "analyze_web_bundle", cause },
        ),
        { source_map_response_cleanup: reason },
      );
    };
    const closed = reader.closed.then(
      () => ({ status: "closed" as const }),
      (cause: unknown) => ({ status: "errored" as const, cause }),
    );
    this.completion = reader
      .cancel(cancelReason)
      .catch(async (cause: unknown) => {
        if (
          signal?.aborted === true &&
          primary === signal.reason &&
          (cause === primary || cause === sourceMapCallerReason(primary))
        ) {
          const terminal = await closed;
          if (terminal.status === "errored" && terminal.cause === cause) return;
        }
        throw cause;
      });
    void this.completion.then(
      () => {
        try {
          reader.releaseLock();
          reason = "Source-map response cancellation completed.";
          this.#resource = undefined;
          this.#released.confirm();
        } catch (cause: unknown) {
          failed(cause);
        }
      },
      (cause: unknown) => {
        try {
          reader.releaseLock();
        } catch (releaseCause: unknown) {
          failed(releaseCause);
        }
        failed(cause);
      },
    );
  }
}

/** Retain a response that may arrive after its fetch caller stops waiting. */
class SourceMapPendingFetch extends Error {
  readonly failure: AnalysisError;
  readonly settled: Promise<void>;
  #resource: { url: string; response?: Response } | undefined;
  /** Confirmed once the late response and any body it carries are released. */
  readonly #released = new AnalysisCleanupRelease();

  get cleanupResources(): readonly string[] {
    return this.#resource === undefined ? [] : [this.#resource.url];
  }

  constructor(
    promise: Promise<Response>,
    signal: AbortSignal,
    resource: string,
  ) {
    const reason = signal.reason;
    super("Source-map fetch is settling after cancellation", { cause: reason });
    this.#resource = { url: resource };
    const cleanup = {
      reason: "Source-map fetch is still settling after cancellation.",
      resources: [resource],
    };
    this.failure =
      reason instanceof SourceMapDeadlineError
        ? new ProviderAdapterError("rea-cdp-browser", "analyze_web_bundle", {
            cause: reason,
            cleanup,
          })
        : cancelledBy(
            "analyze_web_bundle",
            carriedReason(sourceMapCallerReason(reason)),
            { cleanup },
          );
    this.#released.bind(this.failure.bindCleanupResourceOwner(this));
    const finished = (): void => {
      this.#resource = undefined;
      this.#released.confirm();
    };
    this.settled = promise.then(
      async (response) => {
        if (this.#resource !== undefined) this.#resource.response = response;
        if (response.body === null) {
          finished();
          return;
        }
        try {
          const cleanup = new SourceMapResponseCleanup(
            response.body.getReader(),
            response.body,
            reason,
            resource,
            signal,
            sourceMapCallerReason(reason),
          );
          this.failure.bindCleanupDependencies([cleanup.failure]);
          try {
            await cleanup.completion;
            finished();
          } catch {
            this.failure.retainSecondaryFailure(cleanup.failure);
          }
        } catch (cause: unknown) {
          this.failure.retainSecondaryFailure(
            new ProviderCleanupError(
              "rea-cdp-browser",
              [resource],
              {
                reason:
                  "Late source-map response could not be admitted for cleanup.",
              },
              { operation: "analyze_web_bundle", cause },
            ),
          );
        }
      },
      (cause: unknown) => {
        if (cause !== reason)
          this.failure.retainSecondaryFailure(
            new ProviderAdapterError("rea-cdp-browser", "analyze_web_bundle", {
              cause,
            }),
          );
        finished();
      },
    );
  }
}

// A redirect or refused response still owns its unread body until cancellation
// completes; the caller may own a tee sibling that keeps cancellation pending.
const cancelUnreadResponse = async (
  response: Response,
  resource: string,
  primary: unknown,
  signal: AbortSignal | undefined,
  cancelReason?: unknown,
): Promise<void> => {
  if (response.body === null) return;
  const cleanup = new SourceMapResponseCleanup(
    response.body.getReader(),
    response.body,
    primary,
    resource,
    signal,
    cancelReason,
  );
  try {
    await awaitWithAbort(() => cleanup.completion, signal);
  } catch (cause: unknown) {
    if (
      signal?.aborted === true &&
      cause === signal.reason &&
      !(cause instanceof SourceMapDeadlineError) &&
      primary !== cause
    )
      cleanup.failure.retainSecondaryFailure(
        cancelledBy(
          "analyze_web_bundle",
          carriedReason(sourceMapCallerReason(cause)),
        ),
      );
    throw cleanup;
  }
};

/** A response fetched ahead of admission; budgets are still consumed in request order. */
interface PrefetchedSourceMap {
  readonly fetched:
    | { readonly response: Response; readonly fetchedUrl: string }
    | undefined;
  readonly effectiveUrl: string | null;
  readonly failure?: unknown;
  consumed: boolean;
}

const prefetchSourceMap = async (
  request: WebSourceMapRequest,
  input: AnalyzeWebBundleInput,
  signal: AbortSignal | undefined,
  host: SourceMapFetchHost,
): Promise<PrefetchedSourceMap> => {
  let effectiveUrl: string | null = null;
  try {
    const fetched = await fetchFollowingApprovedRedirects(
      request.fetchUrl,
      input.allowed_origins,
      signal,
      host,
      (url) => {
        effectiveUrl = url;
      },
    );
    return { fetched, effectiveUrl, consumed: false };
  } catch (failure: unknown) {
    return { fetched: undefined, effectiveUrl, failure, consumed: false };
  }
};

const fetchOne = async (
  request: WebSourceMapRequest,
  input: AnalyzeWebBundleInput,
  signal: AbortSignal | undefined,
  host: SourceMapFetchHost,
  budget: {
    retainedBytes: number;
    deadlineAt: number;
    deadlineLimitation: string;
    decodedRecords: SourceMapCollectionBudget;
  },
  prefetched?: PrefetchedSourceMap,
  onBodyReady?: () => void,
): Promise<WebSourceMapItem> => {
  if (!approvedUrl(request.fetchUrl, input.allowed_origins))
    return emptySourceMapItem(
      request,
      "policy_filtered",
      "Declared source-map URL must be a credential-free HTTP(S) URL on an approved exact origin.",
    );
  let effectiveUrl: string | null = null;
  let completedResponseIdentity: ResponseIdentity | undefined;
  try {
    let fetched: { response: Response; fetchedUrl: string } | undefined;
    if (prefetched === undefined) {
      fetched = await fetchFollowingApprovedRedirects(
        request.fetchUrl,
        input.allowed_origins,
        signal,
        host,
        (url) => {
          effectiveUrl = url;
        },
      );
    } else {
      prefetched.consumed = true;
      effectiveUrl = prefetched.effectiveUrl;
      if (prefetched.failure !== undefined) throw prefetched.failure;
      fetched = prefetched.fetched;
    }
    if (fetched === undefined)
      return emptySourceMapItem(
        request,
        "policy_filtered",
        "Each source-map redirect must be a credential-free HTTP(S) URL on an approved exact origin.",
        effectiveUrl,
      );
    const { response, fetchedUrl } = fetched;
    try {
      // Admit the resolution identity before reading or retaining its body.
      consumeExpandedBytes(
        budget.decodedRecords,
        jsonByteLength(fetchedUrl) - 4,
      );
    } catch (cause: unknown) {
      try {
        await cancelUnreadResponse(response, fetchedUrl, cause, signal);
      } catch (cleanupCause: unknown) {
        if (isSourceMapLimit(cause)) {
          const error = parseLimitConstraint(
            "analyze_web_bundle",
            "transport",
            cause,
            {
              cleanup: {
                reason:
                  "Source-map response cancellation is incomplete after its output exceeded capacity.",
                resources: [fetchedUrl],
              },
            },
          );
          if (cleanupCause instanceof SourceMapResponseCleanup) {
            error.retainSecondaryFailure(cleanupCause.failure);
            error.bindCleanupDependencies([cleanupCause.failure]);
          }
          throw error;
        }
        throw cause;
      }
      throw cause;
    }
    // This request asks for the whole map. Even valid JSON inside a byte
    // range does not establish the complete source-map representation.
    if (!response.ok || response.status === 206) {
      const limitation =
        response.status === 206
          ? "Source-map server returned HTTP 206 (Partial Content). A complete map response is required."
          : `Source-map server returned HTTP ${String(response.status)}.`;
      await cancelUnreadResponse(
        response,
        fetchedUrl,
        new Error(limitation),
        signal,
      );
      return emptySourceMapItem(
        request,
        "fetch_failed",
        limitation,
        fetchedUrl,
      );
    }
    try {
      checkOperation(
        undefined,
        signal,
        budget.deadlineAt,
        budget.deadlineLimitation,
      );
    } catch (cause: unknown) {
      // The response is already admitted even if the timer callback has not
      // run yet; keep its unread body owned through the interrupted boundary.
      await cancelUnreadResponse(
        response,
        fetchedUrl,
        cause,
        signal,
        sourceMapCallerReason(cause),
      );
      throw cause;
    }
    const body = await readBoundedText(
      response,
      budget,
      budget.decodedRecords.limits.fetchBytes,
      signal,
      fetchedUrl,
    );
    completedResponseIdentity = body.responseIdentity;
    if (!body.text.ok)
      return invalidSourceMapItem(
        request,
        body.text.error.message,
        effectiveUrl,
        body.responseIdentity,
      );
    // The next chain may start now: this chain's requests are complete, so
    // host-observable order stays sequential while decode overlaps fetch.
    onBodyReady?.();
    return normalizeSourceMap(
      request,
      body.text.value,
      body.responseIdentity,
      fetchedUrl,
      {
        signal,
        deadlineAt: budget.deadlineAt,
        deadlineLimitation: budget.deadlineLimitation,
        budget: budget.decodedRecords,
      },
    );
  } catch (failure: unknown) {
    let caught = failure;
    if (caught instanceof SourceMapPendingFetch) {
      if (caught.cause instanceof SourceMapDeadlineError) {
        // Native fetch reports abort completion asynchronously. Check the next
        // event-loop turn without waiting for an uncooperative host indefinitely.
        await Promise.race([
          caught.settled,
          new Promise<void>((resolve) => setImmediate(resolve)),
        ]);
        if (
          !caught.failure.cleanupIncomplete &&
          caught.failure.secondaryFailures.length === 0
        )
          caught = caught.cause;
        else throw caught.failure;
      } else throw caught.failure;
    }
    if (
      caught instanceof SourceMapResponseCleanup &&
      caught.failure.cleanupIncomplete
    )
      throw caught.failure;
    const cause =
      caught instanceof SourceMapResponseCleanup ? caught.cause : caught;
    if (cause instanceof AnalysisError) throw cause;
    if (isSourceMapLimit(cause) && !isSourceMapSizeLimitError(cause))
      throw cause;
    if (
      signal?.aborted === true &&
      !(signal.reason instanceof SourceMapDeadlineError)
    )
      throw cause;
    return emptySourceMapItem(
      request,
      "fetch_failed",
      cause instanceof SourceMapRedirectLocationError ||
        isSourceMapSizeLimitError(cause) ||
        cause instanceof SourceMapDeadlineError
        ? cause.message
        : "Source-map fetch or validation failed.",
      effectiveUrl,
      completedResponseIdentity,
    );
  }
};

/**
 * Fetch redirect statuses per WHATWG Fetch (redirect status list:
 * 301, 302, 303, 307, 308). Single owner for redirect decisions.
 * 300/304/305/306 carry `Location` without being redirects — following
 * them would replace the observed failure with an unrelated map.
 * See https://fetch.spec.whatwg.org/#redirect-status
 */
export const isFetchRedirectStatus = (status: number): boolean =>
  status === 301 ||
  status === 302 ||
  status === 303 ||
  status === 307 ||
  status === 308;

const fetchFollowingApprovedRedirects = async (
  initialUrl: string,
  allowedOrigins: readonly string[],
  signal: AbortSignal | undefined,
  host: SourceMapFetchHost,
  observeResponse: (url: string) => void,
): Promise<{ response: Response; fetchedUrl: string } | undefined> => {
  let current = initialUrl;
  const visited = new Set<string>();
  for (;;) {
    if (signal?.aborted === true) throw signal.reason;
    if (!approvedUrl(current, allowedOrigins)) return undefined;
    if (visited.has(current)) throw new Error("source_map_redirect_loop");
    visited.add(current);
    const response = await promiseWithAbort(
      host.fetch(current, {
        method: "GET",
        headers: {
          Accept: "application/json, application/source-map+json;q=0.9",
        },
        redirect: "manual",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        ...(signal === undefined ? {} : { signal }),
      }),
      signal,
      current,
    );
    observeResponse(current);
    if (signal !== undefined && isAborted(signal)) {
      await cancelUnreadResponse(
        response,
        current,
        signal.reason,
        signal,
        sourceMapCallerReason(signal.reason),
      );
      throw signal.reason;
    }
    // `Location` is a redirect target only for Fetch redirect statuses.
    // Other 3xx responses retain their own HTTP failure (strict identity:
    // never replace the observed failure with an unrelated map).
    if (!isFetchRedirectStatus(response.status))
      return { response, fetchedUrl: current };
    const location = response.headers.get("location");
    if (location === null) return { response, fetchedUrl: current };
    await cancelUnreadResponse(
      response,
      current,
      new Error("Source-map redirect response cleanup failed."),
      signal,
    );
    try {
      current = new URL(location, current).href;
    } catch {
      throw new SourceMapRedirectLocationError(current, location);
    }
  }
};

const readBoundedText = async (
  response: Response,
  budget: { retainedBytes: number },
  maxBytes: number,
  signal: AbortSignal | undefined,
  resource: string,
): Promise<{
  /** The UTF-8 text, or why the bytes are not UTF-8. */
  text: Result<string, ParseFailureError<"malformed">>;
  responseIdentity: ResponseIdentity;
}> => {
  if (response.body === null)
    return {
      text: ok(""),
      responseIdentity: {
        sha256: createHash("sha256").digest("hex"),
        bytes: 0,
        representation: "fetch-response-body-bytes",
      },
    };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let cleanup: SourceMapResponseCleanup | undefined;
  let streamFailure: { cause: unknown } | undefined;
  void reader.closed.catch((cause: unknown) => {
    streamFailure = { cause };
  });
  try {
    for (;;) {
      if (signal?.aborted === true) throw signal.reason;
      const { done, value } = await awaitWithAbort(() => reader.read(), signal);
      if (done) break;
      const nextBytes = value?.byteLength ?? 0;
      if (budget.retainedBytes + bytes + nextBytes > maxBytes) {
        throw sourceMapSizeLimitError(maxBytes);
      }
      if (value !== undefined) chunks.push(value);
      bytes += nextBytes;
    }
  } catch (caught: unknown) {
    let cause = caught;
    // Fetch can error its body with the abort reason before read cancellation.
    // A confirmed errored stream is already terminal and needs only its lock released.
    await Promise.resolve();
    if (
      signal?.aborted === true &&
      cause === signal.reason &&
      streamFailure !== undefined
    ) {
      if (
        streamFailure.cause === cause ||
        streamFailure.cause === sourceMapCallerReason(cause)
      )
        throw cause;
      // A distinct terminal reader failure is an observed physical failure,
      // even when the abort notification wins the promise-delivery race.
      cause = streamFailure.cause;
    }
    cleanup = new SourceMapResponseCleanup(
      reader,
      response.body,
      cause,
      resource,
      signal,
      sourceMapCallerReason(cause),
    );
    if (isSourceMapSizeLimitError(cause)) {
      try {
        // Preserve the size-limit item's existing finalization boundary.
        const completion = cleanup.completion;
        await awaitWithAbort(() => completion, signal);
      } catch (completionFailure: unknown) {
        // The original cancellation's rejection is retained by its owner.
        // A caller abort during that join is a separate observed outcome.
        if (
          signal?.aborted === true &&
          completionFailure === signal.reason &&
          !(completionFailure instanceof SourceMapDeadlineError)
        )
          cleanup.failure.retainSecondaryFailure(
            cancelledBy(
              "analyze_web_bundle",
              carriedReason(sourceMapCallerReason(signal.reason)),
            ),
          );
      }
    }
    throw cleanup;
  } finally {
    if (cleanup === undefined) reader.releaseLock();
  }
  budget.retainedBytes += bytes;
  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const responseIdentity: ResponseIdentity = {
    sha256: sha256Hex(joined),
    bytes,
    representation: "fetch-response-body-bytes",
  };
  try {
    return {
      text: ok(decodeStrictUtf8(joined, "preserve")),
      responseIdentity,
    };
  } catch (cause: unknown) {
    return {
      text: err(
        malformedInput(
          "source-map",
          "Source-map response is not valid UTF-8.",
          { cause },
        ),
      ),
      responseIdentity,
    };
  }
};

const awaitWithAbort = <T>(
  operation: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> => {
  if (signal === undefined) return operation();
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => signal.removeEventListener("abort", abort);
    const abort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    void operation().then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (cause: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(cause);
      },
    );
  });
};

const promiseWithAbort = (
  promise: Promise<Response>,
  signal: AbortSignal | undefined,
  resource: string,
): Promise<Response> => {
  if (signal === undefined) return promise;
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => signal.removeEventListener("abort", abort);
    const abort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new SourceMapPendingFetch(promise, signal, resource));
    };
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(
      (response) => {
        if (settled) return;
        if (signal.aborted) {
          settled = true;
          cleanup();
          reject(
            new SourceMapPendingFetch(
              Promise.resolve(response),
              signal,
              resource,
            ),
          );
          return;
        }
        settled = true;
        cleanup();
        resolve(response);
      },
      (cause: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(cause);
      },
    );
    if (signal.aborted) abort();
  });
};

const normalizeSourceMap = (
  request: WebSourceMapRequest,
  text: string,
  responseIdentity: ResponseIdentity,
  fetchedUrl: string,
  context: SourceMapDecodeContext,
): WebSourceMapItem => {
  const retainedBytesBeforeMap = context.budget.expandedBytes;
  const recordsBeforeMap = context.budget.records;
  const resolvedSourceBytesBeforeMap = context.budget.resolvedSourceBytes;
  const textBytes =
    jsonByteLength(text) +
    artifactMetadataBytes("application/source-map+json", text) -
    4;
  const successBytes =
    retainedBytesBeforeMap -
    SOURCE_MAP_FAILURE_ENVELOPE_BYTES +
    SOURCE_MAP_SUCCESS_ENVELOPE_BYTES +
    textBytes;
  if (successBytes > context.budget.limits.outputBytes)
    return emptySourceMapItem(
      request,
      "fetch_failed",
      `JSON-escaped response text and map metadata exceed the remaining source-map output budget; JSON parsing and decoding were not attempted. ${sourceMapLimitRecovery("output_bytes", context.budget.limits.outputBytes)}`,
      fetchedUrl,
      responseIdentity,
    );
  const parsedJson = safeParseJson(sourceMapJsonText(text));
  if (!parsedJson.ok)
    return invalidSourceMapItem(
      request,
      "Source-map JSON is not a version 3 map.",
      fetchedUrl,
      responseIdentity,
    );
  context.budget.expandedBytes = successBytes;
  try {
    const check = (): void =>
      checkOperation(
        undefined,
        context.signal,
        context.deadlineAt,
        context.deadlineLimitation,
      );
    const inspected = inspectSourceMapValue(parsedJson.value, {
      profile: "browser-collection",
      budget: context.budget,
      limits: context.budget.limits,
      check,
    });
    const sourcesByRaw = new Map<string, string>();
    const resolvedByRoot = prepareResolvedSources(
      inspected.leaves,
      fetchedUrl,
      context.budget,
      sourcesByRaw,
      check,
    );
    check();
    const decoded = decodeValidatedSourceMapLeaves(
      inspected.leaves,
      fetchedUrl,
      check,
    );
    const sourceJsonBytes = new Map<string, number>();
    const nameJsonBytes = new Map<string, number>();
    const originalSources: ParsedSourceMapItem["original_sources"] = [];
    let declarationIndex = 0;
    for (const { leaf } of decoded) {
      const resolvedSources = resolvedByRoot.get(leaf.map.sourceRoot ?? null);
      for (const [index, rawSource] of leaf.map.sources.entries()) {
        if ((index & 255) === 0) check();
        const resolved =
          rawSource === null ? null : (resolvedSources?.get(rawSource) ?? null);
        const sanitized =
          resolved === null ? null : cachedSanitized(sourcesByRaw, resolved);
        const content = leaf.map.sourcesContent?.[index] ?? null;
        const mediaType = sourceMediaType(resolved ?? rawSource);
        consumeExpandedBytes(
          context.budget,
          (sanitized === null
            ? 4
            : cachedJsonBytes(sourceJsonBytes, sanitized)) +
            sourceEntryOverheadBytes(index, declarationIndex) +
            (originalSources.length === 0 ? 0 : 1) +
            (content === null
              ? 0
              : jsonByteLength(content) +
                artifactMetadataBytes(mediaType, content) -
                4),
        );
        originalSources.push({
          source_index: index,
          declaration_index: declarationIndex++,
          source: sanitized,
          artifact:
            content === null ? null : createWebTextArtifact(content, mediaType),
        });
      }
    }
    const mappings: ParsedSourceMapItem["mappings"] = [];
    declarationIndex = 0;
    for (const { leaf, rows } of decoded) {
      const resolvedSources = resolvedByRoot.get(leaf.map.sourceRoot ?? null);
      const declarationBase = declarationIndex;
      declarationIndex += leaf.map.sources.length;
      for (const [line, row] of rows.entries()) {
        if ((line & 255) === 0) check();
        for (const segment of row) {
          if (segment.length === 1) continue;
          const rawSource = leaf.map.sources[segment[1]];
          if (rawSource === undefined) continue;
          const resolved =
            rawSource === null
              ? null
              : (resolvedSources?.get(rawSource) ?? null);
          const source =
            resolved === null ? null : cachedSanitized(sourcesByRaw, resolved);
          const name =
            segment.length === 5 ? (leaf.map.names[segment[4]] ?? null) : null;
          const generatedLine = leaf.offset.line + line + 1;
          const generatedColumn =
            segment[0] + (line === 0 ? leaf.offset.column : 0);
          consumeExpandedBytes(
            context.budget,
            (source === null ? 4 : cachedJsonBytes(sourceJsonBytes, source)) +
              (name === null ? 4 : cachedJsonBytes(nameJsonBytes, name)) +
              mappingRowBytes(
                segment[1],
                declarationBase + segment[1],
                generatedLine,
                generatedColumn,
                segment[2] + 1,
                segment[3],
              ) +
              (mappings.length === 0 ? 0 : 1),
          );
          mappings.push({
            source_index: segment[1],
            declaration_index: declarationBase + segment[1],
            generated_line: generatedLine,
            generated_column: generatedColumn,
            source,
            original_line: segment[2] + 1,
            original_column: segment[3],
            name,
          });
        }
      }
    }
    const modules = originalModuleEdges(originalSources, check, (edge) =>
      consumeExpandedBytes(
        context.budget,
        Buffer.byteLength(JSON.stringify(edge)) + 1,
      ),
    );
    check();
    if (modules.incomplete.length > 0)
      consumeExpandedBytes(
        context.budget,
        jsonByteLength(
          `Module edges are incomplete: ${modules.incomplete.length} of ${originalSources.filter(({ artifact }) => artifact !== null).length} original sources could not be parsed in full (${modules.incomplete.join(", ")}).`,
        ) - 4,
      );
    const parsed = {
      ...sourceMapContext(request, fetchedUrl),
      artifact: sourceMapTextArtifact(text, responseIdentity),
      original_sources: originalSources,
      original_module_edges: modules.edges,
      mappings,
    };
    check();
    return modules.incomplete.length === 0
      ? { ...parsed, status: "included", limitation: null }
      : {
          ...parsed,
          status: "partial",
          limitation: `Module edges are incomplete: ${modules.incomplete.length} of ${originalSources.filter(({ artifact }) => artifact !== null).length} original sources could not be parsed in full (${modules.incomplete.join(", ")}).`,
        };
  } catch (cause: unknown) {
    // Failed interpretations retain completed body identity without consuming
    // the collection budget needed for later valid maps.
    context.budget.expandedBytes = retainedBytesBeforeMap;
    context.budget.records = recordsBeforeMap;
    context.budget.resolvedSourceBytes = resolvedSourceBytesBeforeMap;
    if (isSourceMapLimit(cause)) {
      return emptySourceMapItem(
        request,
        "fetch_failed",
        cause.message,
        fetchedUrl,
        responseIdentity,
      );
    }
    if (
      context.signal?.aborted === true ||
      cause instanceof SourceMapDeadlineError
    )
      throw cause;
    return invalidSourceMapItem(
      request,
      isSourceMapSectionOverlap(cause)
        ? cause.message
        : "Source-map JSON mappings could not be decoded safely.",
      fetchedUrl,
      responseIdentity,
    );
  }
};

interface OriginalModuleEdges {
  readonly edges: ParsedSourceMapItem["original_module_edges"];
  /** Original sources whose dependency edges may be incomplete. */
  readonly incomplete: readonly string[];
}

const originalModuleEdges = (
  sources: ParsedSourceMapItem["original_sources"],
  check: () => void,
  beforeEdge: (
    edge: ParsedSourceMapItem["original_module_edges"][number],
  ) => void,
): OriginalModuleEdges => {
  const edges: ParsedSourceMapItem["original_module_edges"] = [];
  const incomplete: string[] = [];
  for (const source of sources) {
    check();
    if (source.artifact === null) continue;
    const sourceName = source.source;
    if (sourceName === null) {
      incomplete.push(
        `unnamed source at declaration ${String(source.declaration_index)}`,
      );
      continue;
    }
    const parsed = parseJavaScriptSource(
      source.artifact.text,
      originalSourcePath(sourceName),
    );
    check();
    if (parsed === null) {
      incomplete.push(sourceName);
      continue;
    }
    // A recovered program still yields the imports it did parse, but nodes
    // after an unrecoverable point are missing, so the edges are a subset.
    if (parsed.errors.length > 0) incomplete.push(sourceName);
    const seen = new Set<string>();
    let unboundRequires: ReadonlySet<string> | undefined;
    traverseJavaScriptAst(parsed, {
      enter: (node) => {
        check();
        const dependency = originalDependency(node);
        if (dependency === null) return;
        const { kind, specifier, requireCallee } = dependency;
        if (requireCallee !== undefined) {
          unboundRequires ??= new Set(
            analyzeParsedJavaScriptReferences(parsed, "require")
              .filter(
                ({ role, resolution }) =>
                  role === "read" && resolution === "unbound",
              )
              .map(
                ({ location }) =>
                  `${String(location.start.line)}:${String(location.start.column)}`,
              ),
          );
          const location = requireCallee.loc?.start;
          if (
            location === undefined ||
            !unboundRequires.has(
              `${String(location.line)}:${String(location.column)}`,
            )
          )
            return;
        }
        const key = `${kind}\0${specifier}`;
        if (seen.has(key)) return;
        seen.add(key);
        const edge = {
          declaration_index: source.declaration_index,
          from_source: sourceName,
          kind,
          specifier,
          resolved_source: resolveOriginalSource(specifier, sourceName),
        };
        beforeEdge(edge);
        edges.push(edge);
      },
    });
  }
  return { edges, incomplete };
};

/** Derive a language hint without changing the retained source URL identity. */
const originalSourcePath = (source: string): string => {
  const path = URL.parse(source)?.pathname ?? source;
  try {
    return decodeURIComponent(path);
  } catch (cause: unknown) {
    if (!(cause instanceof URIError)) throw cause;
    // A literal or malformed escape must not discard an otherwise useful hint.
    return path;
  }
};

const checkOperation = (
  callerSignal: AbortSignal | undefined,
  operationSignal: AbortSignal | undefined,
  deadlineAt: number,
  deadlineLimitation: string,
): void => {
  if (callerSignal?.aborted === true) throw callerSignal.reason;
  if (operationSignal?.aborted === true) throw operationSignal.reason;
  if (performance.now() >= deadlineAt)
    throw new SourceMapDeadlineError(deadlineLimitation);
};

const approvedUrl = (
  value: string,
  allowedOrigins: readonly string[],
): boolean => {
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.username === "" &&
      parsed.password === "" &&
      allowedOrigins.includes(parsed.origin)
    );
  } catch (cause: unknown) {
    // Non-URL input is not an approved source-map URL.
    void cause;
    return false;
  }
};

const sourceMapContext = (
  request: WebSourceMapRequest,
  effectiveUrl: string | null = null,
) => ({
  script_key: request.scriptKey,
  declared_url: request.declaredUrl,
  effective_url: effectiveUrl,
});

const failedSourceMapBase = (
  request: WebSourceMapRequest,
  limitation: string,
  effectiveUrl: string | null,
  responseIdentity: ResponseIdentity | undefined,
) => ({
  ...sourceMapContext(request, effectiveUrl),
  artifact: null,
  original_sources: [],
  original_module_edges: [],
  mappings: [],
  limitation:
    responseIdentity === undefined
      ? limitation
      : `${limitation} Response text was not retained; completed response body identity is available.`,
});

/** A map that was filtered or whose complete body may not have been read. */
const emptySourceMapItem = (
  request: WebSourceMapRequest,
  status: Exclude<FailedSourceMapStatus, "invalid">,
  limitation: string,
  effectiveUrl: string | null = null,
  responseIdentity?: ResponseIdentity,
): WebSourceMapItem => {
  const base = failedSourceMapBase(
    request,
    limitation,
    effectiveUrl,
    responseIdentity,
  );
  return status === "policy_filtered"
    ? { ...base, status }
    : {
        ...base,
        status,
        ...(responseIdentity === undefined
          ? {}
          : { response_identity: responseIdentity }),
      };
};

/** A completely read body that is not a usable map keeps its identity. */
const invalidSourceMapItem = (
  request: WebSourceMapRequest,
  limitation: string,
  effectiveUrl: string | null,
  responseIdentity: ResponseIdentity,
): WebSourceMapItem => ({
  ...failedSourceMapBase(request, limitation, effectiveUrl, responseIdentity),
  status: "invalid",
  response_identity: responseIdentity,
});

const sourceMapTextArtifact = (
  text: string,
  responseIdentity: ResponseIdentity,
): WebTextArtifact => ({
  sha256: responseIdentity.sha256,
  bytes: responseIdentity.bytes,
  media_type: "application/source-map+json",
  charset: "utf-8",
  text,
});

const sanitizeSource = (value: string): string => {
  try {
    return sanitizeBrowserUrl(new URL(value).href).url;
  } catch (cause: unknown) {
    // Non-URL sources are preserved verbatim.
    void cause;
    return value;
  }
};

/** Resolve and admit source identities once, before allocating public mapping rows. */
const prepareResolvedSources = (
  leaves: readonly SourceMapLeaf[],
  mapUrl: string,
  budget: SourceMapCollectionBudget,
  sanitizedByResolved: Map<string, string>,
  check: () => void,
): ReadonlyMap<string | null, ReadonlyMap<string, string>> => {
  const resolvedByRoot = new Map<string | null, Map<string, string>>();
  let estimate = budget.expandedBytes;
  let resolvedBytes = budget.resolvedSourceBytes;
  for (const { map } of leaves) {
    let sourcesForRoot = resolvedByRoot.get(map.sourceRoot ?? null);
    if (sourcesForRoot === undefined) {
      sourcesForRoot = new Map();
      resolvedByRoot.set(map.sourceRoot ?? null, sourcesForRoot);
    }
    for (const source of map.sources) {
      check();
      if (source === null) continue;
      const sourceKey = source;
      let resolved = sourcesForRoot.get(sourceKey);
      if (resolved === undefined) {
        const candidate = resolveJavaScriptSourceMapUrl(
          source,
          map.sourceRoot,
          mapUrl,
        );
        if (candidate === null) continue;
        resolved = candidate;
      }
      const bytes = Buffer.byteLength(resolved, "utf8");
      if (bytes > budget.limits.fetchBytes - resolvedBytes)
        throw resolvedSourceLimitFailure(budget.limits);
      resolvedBytes += bytes;
      sourcesForRoot.set(sourceKey, resolved);
      const sanitized = cachedSanitized(sanitizedByResolved, resolved);
      estimate += jsonByteLength(sanitized);
      if (estimate > budget.limits.outputBytes)
        throw expandedOutputFailure(budget.limits);
    }
  }
  budget.resolvedSourceBytes = resolvedBytes;
  return resolvedByRoot;
};

const consumeExpandedBytes = (
  budget: SourceMapCollectionBudget,
  bytes: number,
): void => {
  if (bytes > budget.limits.outputBytes - budget.expandedBytes)
    throw expandedOutputFailure(budget.limits);
  budget.expandedBytes += bytes;
};

const expandedOutputFailure = (
  limits: SourceMapLimits,
): ParseFailureError<"limit"> =>
  sourceMapLimitFailure(
    `Expanded source-map evidence exceeds public representation admission.`,
    "output_bytes",
    limits.outputBytes,
  );

const resolvedSourceLimitFailure = (
  limits: SourceMapLimits,
): ParseFailureError<"limit"> =>
  sourceMapLimitFailure(
    `Resolved source-map identities exceed decoder representation admission.`,
    "fetch_bytes",
    limits.fetchBytes,
  );

const artifactMetadataBytes = (mediaType: string, text: string): number =>
  Buffer.byteLength(
    JSON.stringify({
      sha256: "0".repeat(64),
      bytes: Buffer.byteLength(text),
      media_type: mediaType,
      charset: "utf-8",
      text: "",
    }),
  ) - 2;

// Price invariant envelopes once using the producer's representation. Dynamic
// identities keep their own charges when the map's envelope changes.
const EMPTY_SOURCE_MAP_FAILURE = emptySourceMapItem(
  { scriptKey: "", declaredUrl: "", fetchUrl: "" },
  "fetch_failed",
  "x".repeat(SOURCE_MAP_FAILURE_LIMITATION_RESERVE),
);
const SOURCE_MAP_FAILURE_ENVELOPE_BYTES =
  Buffer.byteLength(JSON.stringify(EMPTY_SOURCE_MAP_FAILURE)) - 4;
const SOURCE_MAP_SUCCESS_ENVELOPE_BYTES =
  Buffer.byteLength(
    JSON.stringify({
      ...EMPTY_SOURCE_MAP_FAILURE,
      status: "included",
      limitation: null,
    }),
  ) - 4;

const sourceMapFailureReservation = (
  request: WebSourceMapRequest,
  effectiveUrl: string | null = null,
  limitation?: string,
  status: FailedSourceMapStatus = "fetch_failed",
): number =>
  SOURCE_MAP_FAILURE_ENVELOPE_BYTES +
  jsonByteLength(request.declaredUrl) +
  jsonByteLength(request.scriptKey) +
  (effectiveUrl === null ? 0 : jsonByteLength(effectiveUrl) - 4) +
  Math.max(
    0,
    (limitation === undefined ? 0 : jsonByteLength(limitation)) -
      SOURCE_MAP_FAILURE_LIMITATION_RESERVE -
      2,
  ) +
  jsonByteLength(status) -
  jsonByteLength("fetch_failed");

const sourceEntryOverheadBytes = (
  sourceIndex: number,
  declarationIndex: number,
): number =>
  Buffer.byteLength(
    `{"source_index":${String(sourceIndex)},"declaration_index":${String(declarationIndex)},"source":,"artifact":null}`,
  );

const cachedJsonBytes = (cache: Map<string, number>, value: string): number => {
  const cached = cache.get(value);
  if (cached !== undefined) return cached;
  const bytes = jsonByteLength(value);
  cache.set(value, bytes);
  return bytes;
};

const cachedSanitized = (cache: Map<string, string>, value: string): string => {
  const cached = cache.get(value);
  if (cached !== undefined) return cached;
  const sanitized = sanitizeSource(value);
  cache.set(value, sanitized);
  return sanitized;
};

const mappingRowBytes = (
  sourceIndex: number,
  declarationIndex: number,
  generatedLine: number,
  generatedColumn: number,
  originalLine: number,
  originalColumn: number,
): number =>
  Buffer.byteLength(
    `{"source_index":${String(sourceIndex)},"declaration_index":${String(declarationIndex)},"generated_line":${String(generatedLine)},"generated_column":${String(generatedColumn)},"source":,"original_line":${String(originalLine)},"original_column":${String(originalColumn)},"name":}`,
  );

const resolveOriginalSource = (
  specifier: string,
  base: string,
): string | null => {
  if (!isUrlLikeModuleSpecifier(specifier)) return null;
  try {
    return sanitizeSource(new URL(specifier, base).href);
  } catch (cause: unknown) {
    // Unresolvable source specifiers are represented by null.
    void cause;
    return null;
  }
};

const sourceMediaType = (source: string | null): string =>
  source !== null && isTypeScriptSourcePath(originalSourcePath(source))
    ? "text/typescript"
    : "text/javascript";

const originalDependency = (
  node: t.Node,
): {
  readonly kind: ParsedSourceMapItem["original_module_edges"][number]["kind"];
  readonly specifier: string;
  readonly requireCallee?: t.Identifier;
} | null => {
  const moduleSource = semanticStaticModuleSource(node);
  if (moduleSource !== null)
    return { kind: "static_import", specifier: moduleSource.value };
  if (t.isImportExpression(node)) {
    const specifier = stringValue(node.source);
    return specifier === undefined
      ? null
      : { kind: "dynamic_import", specifier };
  }
  if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
    const callee = unwrapJavaScriptExpression(node.callee).node;
    if (!t.isIdentifier(callee, { name: "require" })) return null;
    const specifier = stringValue(node.arguments[0]);
    return specifier === undefined
      ? null
      : { kind: "require", specifier, requireCallee: callee };
  }
  // `import x = require("m")` is only legal at module top level and always
  // refers to the host loader, so it needs no unbound-`require` check. An
  // entity-name alias or an erased `import type` declares no dependency.
  if (t.isTSImportEqualsDeclaration(node)) {
    const specifier = semanticImportEqualsSpecifier(node);
    return specifier === null ? null : { kind: "require", specifier };
  }
  return null;
};
