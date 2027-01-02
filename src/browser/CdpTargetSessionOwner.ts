import { addAbortListener } from "node:events";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
} from "../resources/index.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import {
  analysisErrorWithCleanupFailure,
  withInheritedCleanupOwnership,
} from "../domain/analysisErrorCleanup.js";
import { CdpConnection } from "./CdpConnection.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { RetryableClose } from "../kernel/RetryableClose.js";
import { AbortedWait, waitForAbortable } from "../process/AbortablePromise.js";

class CdpTransportCleanupFailure extends ProviderCleanupError {
  readonly transportCause: unknown;

  constructor(
    readonly cleanupLeases: readonly AnalysisCleanupLease[],
    failure: {
      readonly resources: readonly string[];
      readonly operation: string;
      readonly diagnostics: Readonly<Record<string, JsonValue>>;
      readonly cause: unknown;
    },
  ) {
    super("rea-cdp-browser", failure.resources, failure.diagnostics, {
      operation: failure.operation,
      cause: failure.cause,
    });
    this.transportCause = failure.cause;
    new AnalysisCleanupLeaseGroup(this, cleanupLeases);
  }
}

interface ComposedConnectCleanupFailure {
  readonly primary: AnalysisError;
  readonly cleanupFailure: AnalysisError;
}

const composedConnectCleanupFailures = new WeakMap<
  AnalysisError,
  ComposedConnectCleanupFailure
>();

export const bindCdpTransportCleanup = <Failure extends AnalysisError>(
  cause: unknown,
  failure: Failure,
): Failure => {
  if (cause instanceof CdpTransportCleanupFailure)
    new AnalysisCleanupLeaseGroup(failure, cause.cleanupLeases);
  return failure;
};

type ConnectionActivity =
  | { readonly kind: "idle" | "active" }
  | { readonly kind: "draining"; readonly settle: () => void };

interface EvictedSocket {
  readonly kind: "evicted";
  release?:
    | { readonly kind: "closing" }
    | { readonly kind: "failed"; readonly failure: ProviderCleanupError };
}

type SocketMembership =
  | { readonly kind: "dedicated" }
  | EvictedSocket
  | { readonly kind: "candidate"; readonly url: string }
  | {
      readonly kind: "admitted";
      readonly url: string;
      readonly unsubscribe: () => void;
    };

interface OwnedConnection {
  readonly connection: CdpConnection;
  operation: BrowserObservationOperation;
  readonly resource: string;
  readonly cleanupLease: AnalysisCleanupLease;
  activity: ConnectionActivity;
  activeLeases: number;
  socket: SocketMembership;
  readonly finishAttempt: RetryableClose;
}

const hasPendingRelease = (record: OwnedConnection): boolean =>
  !record.cleanupLease.released &&
  record.socket.kind === "evicted" &&
  (record.socket.release !== undefined || record.activity.kind === "idle");

const drainActivity = (record: OwnedConnection): Promise<void> =>
  new Promise((settle) => {
    record.activity = { kind: "draining", settle };
  });

const settleActivity = (record: OwnedConnection): void => {
  const { activity } = record;
  record.activity = { kind: "idle" };
  if (activity.kind === "draining") activity.settle();
};

interface BrowserSocketWaiter {
  readonly operation: BrowserObservationOperation;
  readonly commandTimeoutMs: number;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (connection: CdpConnection) => void;
  readonly reject: (cause: unknown) => void;
  readonly subscription: ReturnType<typeof addAbortListener> | undefined;
}

interface PendingBrowserSocketOutcome {
  readonly cleanupFailure: unknown;
}

interface PendingBrowserSocket {
  readonly controller: AbortController;
  readonly waiters: Set<BrowserSocketWaiter>;
  readonly done: Promise<PendingBrowserSocketOutcome | undefined>;
}

interface SessionShutdown {
  readonly attempt: RetryableClose;
  admissionsDrained?: () => void;
}

export class CdpTargetSessionOwner {
  readonly #connections = new Map<CdpConnection, OwnedConnection>();
  readonly #browserSockets = new Map<string, OwnedConnection>();
  readonly #pendingBrowserSockets = new Map<string, PendingBrowserSocket>();
  #shutdown: SessionShutdown | undefined;
  #admissions = 0;

  async acquireBrowserSocket(
    url: string,
    operation: BrowserObservationOperation,
    options: ExecutionOptions,
    commandTimeoutMs: number,
  ): Promise<CdpConnection> {
    this.#assertOpen(operation);
    const pending = await waitForAbortable(this.retryPending(), options.signal);
    if (pending instanceof AbortedWait) throw cancelledBy(operation, pending);
    while (true) {
      this.#assertOpen(operation);
      if (options.signal?.aborted === true)
        throw cancelledBy(operation, options.signal);
      const record = this.#browserSockets.get(url);
      if (record === undefined)
        return this.#joinPendingBrowserSocket(
          url,
          operation,
          options,
          commandTimeoutMs,
        );
      if (record.connection.isReusable()) {
        if (record.activity.kind === "idle")
          record.activity = { kind: "active" };
        record.activeLeases += 1;
        record.operation = operation;
        return record.connection.withOperation(operation, commandTimeoutMs);
      }
      this.#evictRecord(record);
      if (record.activeLeases === 0) await this.#releaseTransportRecord(record);
    }
  }

  #joinPendingBrowserSocket(
    url: string,
    operation: BrowserObservationOperation,
    options: ExecutionOptions,
    commandTimeoutMs: number,
  ): Promise<CdpConnection> {
    const { signal } = options;
    const pending =
      this.#pendingBrowserSockets.get(url) ??
      this.#startBrowserSocket(url, operation, commandTimeoutMs);
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        waiter.subscription?.[Symbol.dispose]();
        if (!pending.waiters.delete(waiter)) return;
        const cancelError = cancelledBy(
          operation,
          carriedReason(signal?.reason),
        );
        if (pending.waiters.size > 0) {
          reject(cancelError);
          return;
        }
        if (this.#pendingBrowserSockets.get(url) === pending)
          this.#pendingBrowserSockets.delete(url);
        pending.controller.abort(signal?.reason);
        void pending.done.then((outcome) => {
          if (outcome !== undefined)
            reject(rebindPendingConnectFailure(outcome.cleanupFailure, waiter));
          else reject(cancelError);
        }, reject);
      };
      const waiter: BrowserSocketWaiter = {
        operation,
        commandTimeoutMs,
        signal,
        resolve,
        reject,
        subscription:
          signal === undefined ? undefined : addAbortListener(signal, onAbort),
      };
      pending.waiters.add(waiter);
      if (signal?.aborted === true) onAbort();
    });
  }

  #startBrowserSocket(
    url: string,
    initialOperation: BrowserObservationOperation,
    commandTimeoutMs: number,
  ): PendingBrowserSocket {
    const controller = new AbortController();
    const waiters = new Set<BrowserSocketWaiter>();
    const opening = this.connect(
      url,
      initialOperation,
      { signal: controller.signal },
      "browser-endpoint",
      { commandTimeoutMs, handshakeTimeoutMs: MAX_NODE_TIMER_DELAY_MS },
    );
    const pending = {
      controller,
      waiters,
      done: this.#publishBrowserSocket(url, waiters, opening),
    };
    this.#pendingBrowserSockets.set(url, pending);
    return pending;
  }

  async #publishBrowserSocket(
    url: string,
    waiters: Set<BrowserSocketWaiter>,
    opening: Promise<CdpConnection>,
  ): Promise<PendingBrowserSocketOutcome | undefined> {
    const takeWaiters = (): BrowserSocketWaiter[] => {
      if (this.#pendingBrowserSockets.get(url)?.waiters === waiters)
        this.#pendingBrowserSockets.delete(url);
      const snapshot = [...waiters];
      waiters.clear();
      for (const waiter of snapshot) waiter.subscription?.[Symbol.dispose]();
      return snapshot;
    };
    try {
      const root = await opening;
      const callers = takeWaiters();
      if (callers.length === 0) {
        await this.finish(root);
        return undefined;
      }
      const record = this.#connections.get(root);
      if (record !== undefined) {
        record.activeLeases = callers.length;
        if (
          this.#shutdown === undefined &&
          record.socket.kind === "dedicated" &&
          root.isReusable()
        ) {
          record.socket = { kind: "candidate", url };
          this.#browserSockets.set(url, record);
        }
      }
      for (const waiter of callers) {
        waiter.resolve(
          root.withOperation(waiter.operation, waiter.commandTimeoutMs),
        );
      }
      return undefined;
    } catch (cause: unknown) {
      const callers = takeWaiters();
      for (const waiter of callers) {
        waiter.reject(rebindPendingConnectFailure(cause, waiter));
      }
      if (
        callers.length === 0 &&
        ((cause instanceof AnalysisError && cause.cleanupIncomplete) ||
          cause instanceof AggregateError)
      )
        return { cleanupFailure: cause };
      return undefined;
    }
  }

  admitBrowserSocket(connection: CdpConnection): void {
    const root = connection.transportRoot;
    const record = this.#connections.get(root);
    if (record?.socket.kind !== "candidate") return;
    const { url } = record.socket;
    if (
      this.#shutdown !== undefined ||
      !root.isReusable() ||
      this.#browserSockets.get(url) !== record
    ) {
      this.#evictRecord(record);
      return;
    }
    const onUnusable = (): void => {
      this.#evictRecord(record);
      if (record.activeLeases === 0 && this.#shutdown === undefined)
        void this.#releaseTransportRecord(record).catch(() => undefined);
    };
    const offDisconnect = root.onDisconnect(onUnusable);
    const offProtocolFailure = root.onProtocolFailure(onUnusable);
    record.socket = {
      kind: "admitted",
      url,
      unsubscribe: () => {
        offDisconnect();
        offProtocolFailure();
      },
    };
  }

  async releaseBrowserSocket(
    connection: CdpConnection,
    cleanup?: () => Promise<boolean>,
  ): Promise<void> {
    const record = this.#connections.get(connection.transportRoot);
    if (record === undefined) return;
    let outcome: Result<boolean, unknown> = ok(!record.cleanupLease.released);
    if (cleanup !== undefined && !record.cleanupLease.released) {
      try {
        outcome = ok(await cleanup());
      } catch (cause: unknown) {
        outcome = err(cause);
      }
    }
    if (record.activeLeases > 0) record.activeLeases -= 1;
    const disposition = this.#socketDisposition(record, outcome);
    if (disposition === "evict") this.#evictRecord(record);
    try {
      if (disposition === "close")
        await this.#releaseTransportRecord(
          record,
          outcome.ok ? undefined : outcome,
        );
      if (!outcome.ok)
        throw outcome.error instanceof CdpTransportCleanupFailure
          ? outcome.error
          : cleanupError(record, outcome.error);
    } finally {
      if (record.activeLeases === 0) settleActivity(record);
    }
  }

  #socketDisposition(
    record: OwnedConnection,
    cleanup: Result<boolean, unknown>,
  ): "keep" | "evict" | "close" {
    if (
      !cleanup.ok ||
      !cleanup.value ||
      !record.connection.isReusable() ||
      (record.socket.kind === "evicted" &&
        record.socket.release?.kind === "failed")
    )
      return "close";
    if (this.#shutdown !== undefined || record.socket.kind === "evicted")
      return record.activeLeases === 0 ? "close" : "evict";
    if (record.activeLeases > 0) return "keep";
    return record.socket.kind === "admitted" ? "keep" : "close";
  }

  async evictBrowserSocket(connection: CdpConnection): Promise<void> {
    await this.releaseBrowserSocket(connection, async () => false);
  }

  async connect(
    url: string,
    operation: BrowserObservationOperation,
    options: ExecutionOptions,
    resource: string,
    limits?: {
      readonly maxPayloadBytes?: number;
      readonly commandTimeoutMs?: number;
      readonly handshakeTimeoutMs?: number;
    },
  ): Promise<CdpConnection> {
    this.#assertOpen(operation);
    const pending = await waitForAbortable(this.retryPending(), options.signal);
    if (pending instanceof AbortedWait) throw cancelledBy(operation, pending);
    this.#assertOpen(operation);
    if (options.signal?.aborted === true)
      throw cancelledBy(operation, options.signal);
    this.#admissions += 1;
    let connection: CdpConnection | undefined;
    try {
      return await CdpConnection.connect(
        url,
        operation,
        options.signal,
        limits,
        (opened) => {
          connection = opened;
          this.#register(opened, operation, resource);
        },
      );
    } catch (cause: unknown) {
      if (connection === undefined) throw cause;
      try {
        await this.finish(connection);
      } catch (cleanupCause: unknown) {
        if (
          cause instanceof AnalysisError &&
          cleanupCause instanceof AnalysisError
        ) {
          const combined = bindCdpTransportCleanup(
            cleanupCause,
            analysisErrorWithCleanupFailure(cause, cleanupCause, operation),
          );
          composedConnectCleanupFailures.set(combined, {
            primary: cause,
            cleanupFailure: cleanupCause,
          });
          throw combined;
        }
        throw new AggregateError(
          [cause, cleanupCause],
          `CDP operation ${operation} failed during handshake and cleanup remains incomplete.`,
          { cause },
        );
      }
      throw cause;
    } finally {
      this.#admissions -= 1;
      if (this.#admissions === 0) this.#shutdown?.admissionsDrained?.();
    }
  }

  #register(
    root: CdpConnection,
    operation: BrowserObservationOperation,
    resource: string,
  ): void {
    this.#connections.set(root, {
      connection: root,
      operation,
      resource,
      cleanupLease: new AnalysisCleanupLease(() => root.close(), [resource]),
      activity: { kind: "active" },
      activeLeases: 1,
      socket: { kind: "dedicated" },
      finishAttempt: new RetryableClose(),
    });
  }

  async finish(
    connection: CdpConnection,
    cleanup?: () => Promise<void>,
  ): Promise<void> {
    const record = this.#connections.get(connection.transportRoot);
    if (record === undefined) return;
    const evicted = this.#evictRecord(record);
    if (evicted.release?.kind === "failed") throw evicted.release.failure;
    return record.finishAttempt.run(async () => {
      record.activeLeases = 0;
      try {
        if (cleanup !== undefined) await cleanup();
        await this.#releaseTransportRecord(record);
      } catch (cause: unknown) {
        const failure =
          cause instanceof CdpTransportCleanupFailure
            ? cause
            : cleanupError(record, cause);
        evicted.release = { kind: "failed", failure };
        throw failure;
      } finally {
        settleActivity(record);
      }
    });
  }

  async close(): Promise<void> {
    const shutdown = (this.#shutdown ??= { attempt: new RetryableClose() });
    return shutdown.attempt.run(() => this.#closeAll(shutdown));
  }

  retryPending(): Promise<void> {
    return this.#releaseTransports("pending");
  }

  async #releaseTransports(scope: "pending" | "all"): Promise<void> {
    const failures: CdpTransportCleanupFailure[] = [];
    for (const record of this.#connections.values()) {
      if (scope === "pending" && !hasPendingRelease(record)) continue;
      try {
        await this.#releaseTransportRecord(record);
      } catch (cause: unknown) {
        if (cause instanceof CdpTransportCleanupFailure) failures.push(cause);
        else throw cause;
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw aggregateCleanupFailures(failures);
  }

  #assertOpen(operation: BrowserObservationOperation): void {
    if (this.#shutdown === undefined) return;
    throw new AnalysisCapabilityUnavailableError(
      "rea-cdp-browser",
      operation,
      "CDP provider is closing and cannot admit another session.",
    );
  }

  #evictRecord(record: OwnedConnection): EvictedSocket {
    const { socket } = record;
    if (socket.kind === "evicted") return socket;
    const evicted: EvictedSocket = { kind: "evicted" };
    record.socket = evicted;
    if (socket.kind === "dedicated") return evicted;
    if (this.#browserSockets.get(socket.url) === record)
      this.#browserSockets.delete(socket.url);
    if (socket.kind === "admitted") socket.unsubscribe();
    return evicted;
  }

  async #releaseTransportRecord(
    record: OwnedConnection,
    primaryFailure?: { readonly error: unknown },
  ): Promise<void> {
    const evicted = this.#evictRecord(record);
    evicted.release ??= { kind: "closing" };
    try {
      await record.cleanupLease.release();
      delete evicted.release;
      if (record.activeLeases === 0)
        this.#connections.delete(record.connection);
    } catch (cause: unknown) {
      const combinedCause =
        primaryFailure === undefined
          ? cause
          : new AggregateError(
              [primaryFailure.error, cause],
              "Target cleanup and CDP transport close both failed.",
              { cause: primaryFailure.error },
            );
      const failure = cleanupError(record, combinedCause);
      evicted.release = { kind: "failed", failure };
      throw failure;
    }
  }

  async #closeAll(shutdown: SessionShutdown): Promise<void> {
    if (this.#admissions > 0) {
      await new Promise<void>((resolve) => {
        shutdown.admissionsDrained = resolve;
      });
      delete shutdown.admissionsDrained;
    }
    const active = [...this.#connections.values()].filter(
      ({ activity }) => activity.kind === "active",
    );
    if (active.length > 0) await Promise.all(active.map(drainActivity));
    await this.#releaseTransports("all");
  }
}

const rebindPendingConnectFailure = (
  cause: unknown,
  waiter: Pick<BrowserSocketWaiter, "operation" | "signal">,
): unknown => {
  if (cause instanceof BrowserObservationError) {
    const rebound = cause.forOperation(waiter.operation);
    return withInheritedCleanupOwnership(rebound, cause);
  }
  if (cause instanceof AnalysisCancelledError) {
    const rebound = cancelledBy(
      waiter.operation,
      carriedReason(waiter.signal?.reason ?? cause.cause),
      { cleanup: cause.cleanup },
    );
    return withInheritedCleanupOwnership(rebound, cause);
  }
  if (cause instanceof AnalysisError) {
    const composed = composedConnectCleanupFailures.get(cause);
    if (composed !== undefined) {
      const reboundPrimary = rebindPendingConnectFailure(
        composed.primary,
        waiter,
      );
      if (
        reboundPrimary instanceof AnalysisError &&
        reboundPrimary !== composed.primary
      ) {
        const reboundComposed = bindCdpTransportCleanup(
          composed.cleanupFailure,
          analysisErrorWithCleanupFailure(
            reboundPrimary,
            composed.cleanupFailure,
            waiter.operation,
          ),
        );
        composedConnectCleanupFailures.set(reboundComposed, {
          primary: reboundPrimary,
          cleanupFailure: composed.cleanupFailure,
        });
        return reboundComposed;
      }
      return cause;
    }
  }
  if (
    cause instanceof CdpTransportCleanupFailure &&
    cause.operation !== waiter.operation
  ) {
    return new CdpTransportCleanupFailure(cause.cleanupLeases, {
      resources: cause.cleanupResources,
      operation: waiter.operation,
      diagnostics: cause.diagnostics ?? {},
      cause: cause.transportCause,
    });
  }
  return cause;
};

const cleanupError = (
  record: OwnedConnection,
  cause: unknown,
): CdpTransportCleanupFailure =>
  new CdpTransportCleanupFailure([record.cleanupLease], {
    resources: [record.resource],
    operation: record.operation,
    cause,
    diagnostics: {
      reason:
        cause instanceof AnalysisError
          ? (cause.userMessage ?? cause.message)
          : errorMessage(cause),
    },
  });

const aggregateCleanupFailures = (
  failures: readonly CdpTransportCleanupFailure[],
): CdpTransportCleanupFailure =>
  new CdpTransportCleanupFailure(
    failures.flatMap((failure) => failure.cleanupLeases),
    {
      resources: failures.flatMap(({ cleanupResources }) => cleanupResources),
      operation: "close_cdp_transports",
      cause: new AggregateError(
        failures,
        "One or more REA-owned CDP transports remain open.",
      ),
      diagnostics: {
        failures: failures.map(({ message, diagnostics }) => ({
          message,
          diagnostics: diagnostics ?? {},
        })),
      },
    },
  );
