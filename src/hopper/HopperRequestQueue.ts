import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import type {
  ProgressReporter,
  ProgressUpdate,
} from "../ports/ProgressReporter.js";
import { hopperOperationStage } from "./HopperOperationStage.js";
import type { HopperBridgeEvent } from "./protocol.js";
import {
  hopperCancelledBySignal,
  type HopperError,
  HopperProcessError,
  HopperProtocolError,
  HopperRemoteError,
  HopperTimeoutError,
} from "./HopperErrors.js";
import type { BridgeMaxReplyBytes } from "../config/bridgeMaxReplyBytes.js";
import type { BridgeMaxRequestBytes } from "../config/bridgeMaxRequestBytes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { ProviderRequestCallerState } from "../domain/providerOperationHealth.js";
import type { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import { err, type Result } from "../domain/result.js";

/** A request oversize refusal is reported before the request reaches Hopper. */
export type HopperRequestFailure =
  | HopperError
  | AnalysisResourceConstraintError;
type HopperRequestResult = Result<JsonValue, HopperRequestFailure>;

interface HopperRequestQueueOptions {
  readonly signal?: AbortSignal;
  /** Caller deadline from admission, including time waiting in the FIFO. */
  readonly timeoutMs?: number;
  readonly progress?: ProgressReporter;
  /**
   * Ceilings admitted with this request in the caller's context. They are
   * handed to the sender only when the request reaches the wire, so queued
   * work cannot change the ceiling of the request Hopper is answering, and a
   * write outside the caller's context never reads the settings again.
   */
  readonly requestLimit?: BridgeMaxRequestBytes;
  readonly replyLimit?: BridgeMaxReplyBytes;
}

/**
 * How far one request got toward Hopper. Only this queue moves it forward:
 * `queued` never left REA, `sent` reached Hopper's serial bridge, and
 * `replied` means Hopper answered.
 */
type HopperWireStage = "queued" | "sent" | "replied";

/**
 * Why the caller stopped waiting before Hopper answered. `settled` means the
 * caller received Hopper's reply or a transport failure.
 */
type HopperCallerState = "waiting" | "settled" | HopperAbandonment["kind"];
type HopperAbandonment =
  | { readonly kind: "cancelled" }
  | { readonly kind: "timed_out"; readonly timeoutMs: number };

export interface HopperRequestActivity {
  readonly requestId: number;
  readonly operation: string;
  readonly elapsedMs: number;
  readonly callerState: ProviderRequestCallerState;
  readonly queuedRequests: number;
}

type RequestSender = (
  request: {
    readonly id: number;
    readonly method: string;
    readonly params: JsonValue;
    readonly requestLimit: BridgeMaxRequestBytes | undefined;
    readonly replyLimit: BridgeMaxReplyBytes | undefined;
  },
  failed: () => void,
) => void;

interface QueuedRequest {
  readonly id: number;
  readonly method: string;
  readonly params: JsonValue;
  readonly requestLimit: BridgeMaxRequestBytes | undefined;
  readonly replyLimit: BridgeMaxReplyBytes | undefined;
  readonly signal: AbortSignal | undefined;
  readonly progress: ProgressReporter | undefined;
  readonly resolve: (result: HopperRequestResult) => void;
  readonly onAbort: (() => void) | undefined;
  callerState: HopperCallerState;
  stage: HopperWireStage;
  startedAt: number | undefined;
  heartbeat: NodeJS.Timeout | undefined;
  deadline: NodeJS.Timeout | undefined;
  readonly deadlineAt: number | undefined;
  readonly timeoutMs: number | undefined;
}

/** FIFO that keeps the wire serialized until Hopper actually replies. */
export class HopperRequestQueue {
  readonly #queue: QueuedRequest[] = [];
  #active: QueuedRequest | undefined;

  constructor(private readonly send: RequestSender) {}

  /** Settle the caller on reply, cancellation, or deadline; retain active wire work. */
  run(
    id: number,
    method: string,
    params: JsonValue,
    options: HopperRequestQueueOptions,
  ): Promise<HopperRequestResult> {
    if (options.signal?.aborted === true)
      return Promise.resolve(err(hopperCancelledBySignal(options.signal)));
    const timeoutMs = options.timeoutMs;
    if (
      timeoutMs !== undefined &&
      (!Number.isInteger(timeoutMs) ||
        timeoutMs < 0 ||
        timeoutMs > MAX_NODE_TIMER_DELAY_MS)
    )
      return Promise.resolve(
        err(
          new HopperProtocolError(
            `Hopper timeoutMs must be an integer between 0 and ${String(MAX_NODE_TIMER_DELAY_MS)}`,
          ),
        ),
      );
    if (timeoutMs === 0)
      return Promise.resolve(
        err(
          new HopperTimeoutError(
            0,
            method,
            id,
            "not_started",
            hopperOperationStage(method),
          ),
        ),
      );
    return new Promise((resolve) => {
      let entry: QueuedRequest;
      const onAbort =
        options.signal === undefined
          ? undefined
          : () => this.#abandon(entry, { kind: "cancelled" });
      entry = {
        id,
        method,
        params,
        requestLimit: options.requestLimit,
        replyLimit: options.replyLimit,
        signal: options.signal,
        progress: options.progress,
        resolve,
        onAbort,
        callerState: "waiting",
        stage: "queued",
        startedAt: undefined,
        heartbeat: undefined,
        deadline: undefined,
        deadlineAt:
          timeoutMs === undefined ? undefined : performance.now() + timeoutMs,
        timeoutMs,
      };
      this.#queue.push(entry);
      if (onAbort !== undefined)
        options.signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== undefined)
        entry.deadline = setTimeout(
          () => this.#abandon(entry, { kind: "timed_out", timeoutMs }),
          timeoutMs,
        );
      if (this.#active !== undefined || this.#queue.length > 1)
        this.#report(
          entry,
          `${method} queued behind ${String(this.#size() - 1)} Hopper request(s)`,
        );
      this.#drain();
    });
  }

  /** Settle the active wire request. False identifies an unexpected response id. */
  accept(id: number, result: HopperRequestResult): boolean {
    const entry = this.#active;
    if (entry === undefined || entry.id !== id) return false;
    this.#expireIfElapsed(entry);
    entry.stage = "replied";
    this.#releaseWire(entry);
    this.#settleCaller(
      entry,
      result.ok ? result : err(withRequestContext(result.error, entry)),
      "settled",
    );
    this.#active = undefined;
    this.#drain();
    return true;
  }

  /** Forward one correlated bridge event without releasing the wire request. */
  acceptEvent(event: HopperBridgeEvent): boolean {
    const entry = this.#active;
    if (entry === undefined || entry.id !== event.id) return false;
    if (event.event.type === "progress" && entry.callerState === "waiting") {
      if (event.event.terminal === true && entry.heartbeat !== undefined) {
        clearInterval(entry.heartbeat);
        entry.heartbeat = undefined;
      }
      this.#reportUpdate(entry, {
        phase: event.event.phase,
        completed: event.event.completed,
        total: event.event.total,
        message: event.event.message,
        ...(event.event.terminal === undefined
          ? {}
          : { terminal: event.event.terminal }),
      });
    }
    return true;
  }

  /**
   * Fail the request on the wire with a rejection the bridge could not
   * attribute by id. False when no request is on the wire.
   */
  failActive(error: HopperRequestFailure): boolean {
    const active = this.#active;
    if (active === undefined || active.stage !== "sent") return false;
    return this.accept(active.id, err(error));
  }

  /** Fail the active wire request and every request still waiting in the FIFO. */
  failAll(error: HopperRequestFailure): void {
    const active = this.#active;
    this.#active = undefined;
    if (active !== undefined) {
      this.#releaseWire(active);
      this.#settleCaller(
        active,
        err(withRequestContext(error, active)),
        "settled",
      );
    }
    for (const entry of this.#queue.splice(0))
      this.#settleCaller(
        entry,
        err(withRequestContext(error, entry)),
        "settled",
      );
  }

  /** Snapshot the one request still occupying Hopper's serial Python thread. */
  activity(): HopperRequestActivity | null {
    const active = this.#active;
    if (
      active === undefined ||
      active.startedAt === undefined ||
      // The caller settles and the wire releases in one synchronous step.
      active.callerState === "settled"
    )
      return null;
    return {
      requestId: active.id,
      operation: active.method,
      elapsedMs: Math.max(0, Math.round(performance.now() - active.startedAt)),
      callerState: active.callerState,
      queuedRequests: this.#queue.length,
    };
  }

  /** Return whether an id belongs to a request that has not crossed the wire. */
  hasQueued(id: number): boolean {
    return this.#queue.some((entry) => entry.id === id);
  }

  #size(): number {
    return this.#queue.length + (this.#active === undefined ? 0 : 1);
  }

  #drain(): void {
    if (this.#active !== undefined) return;
    const entry = this.#queue.shift();
    if (entry === undefined) return;
    if (this.#expireIfElapsed(entry)) {
      this.#drain();
      return;
    }
    if (entry.signal?.aborted === true) {
      this.#abandon(entry, { kind: "cancelled" });
      this.#drain();
      return;
    }
    this.#active = entry;
    entry.startedAt = performance.now();
    this.#report(entry, `${entry.method} started on Hopper's serial bridge`);
    this.#expireIfElapsed(entry);
    // A progress observer may cancel or tear down synchronously before send.
    // No native work exists yet, so it is safe to release this reserved slot.
    if (this.#active !== entry || entry.callerState !== "waiting") {
      if (this.#active === entry) {
        this.#active = undefined;
        this.#releaseWire(entry);
        this.#drain();
      }
      return;
    }
    entry.heartbeat = setInterval(() => {
      if (entry.callerState !== "waiting" || entry.startedAt === undefined)
        return;
      const elapsed = Math.round(performance.now() - entry.startedAt);
      this.#report(
        entry,
        `${entry.method} is still running in Hopper (${String(elapsed)} ms elapsed)`,
      );
    }, 1_000);
    try {
      entry.stage = "sent";
      this.send(
        {
          id: entry.id,
          method: entry.method,
          params: entry.params,
          requestLimit: entry.requestLimit,
          replyLimit: entry.replyLimit,
        },
        () =>
          this.accept(
            entry.id,
            err(
              new HopperProcessError(null, {
                operation: entry.method,
                requestId: entry.id,
                providerState: "unreachable",
                stage: hopperOperationStage(entry.method),
              }),
            ),
          ),
      );
    } catch (cause: unknown) {
      this.accept(
        entry.id,
        err(new HopperProtocolError("Hopper socket write failed", { cause })),
      );
    }
  }

  #expireIfElapsed(entry: QueuedRequest): boolean {
    if (
      entry.deadlineAt !== undefined &&
      entry.timeoutMs !== undefined &&
      performance.now() >= entry.deadlineAt
    )
      this.#abandon(entry, { kind: "timed_out", timeoutMs: entry.timeoutMs });
    return entry.callerState !== "waiting";
  }

  /**
   * Settle a caller that stops waiting before Hopper answers. The stage the
   * request reached decides the outcome for cancellation and deadline alike:
   * a queued request never reached Hopper, while a sent one keeps the wire
   * until Hopper replies and its effect is unknown.
   */
  #abandon(entry: QueuedRequest, reason: HopperAbandonment): void {
    if (entry.callerState !== "waiting") return;
    const requestSent = entry.stage === "sent";
    if (this.#active !== entry) {
      const index = this.#queue.indexOf(entry);
      if (index >= 0) this.#queue.splice(index, 1);
    }
    let error: HopperError;
    switch (reason.kind) {
      case "cancelled":
        error = hopperCancelledBySignal(entry.signal, requestSent);
        break;
      case "timed_out":
        error = new HopperTimeoutError(
          reason.timeoutMs,
          entry.method,
          entry.id,
          requestSent ? "busy" : "not_started",
          hopperOperationStage(entry.method),
        );
        break;
      default:
        error = reason satisfies never;
    }
    this.#settleCaller(entry, err(error), reason.kind);
  }

  #settleCaller(
    entry: QueuedRequest,
    result: HopperRequestResult,
    callerState: Exclude<HopperCallerState, "waiting">,
  ): void {
    if (entry.callerState !== "waiting") return;
    entry.callerState = callerState;
    if (entry.deadline !== undefined) clearTimeout(entry.deadline);
    entry.deadline = undefined;
    if (this.#active === entry && entry.heartbeat !== undefined) {
      clearInterval(entry.heartbeat);
      entry.heartbeat = undefined;
    }
    if (entry.signal !== undefined && entry.onAbort !== undefined)
      entry.signal.removeEventListener("abort", entry.onAbort);
    entry.resolve(result);
  }

  #releaseWire(entry: QueuedRequest): void {
    if (entry.heartbeat !== undefined) clearInterval(entry.heartbeat);
    entry.heartbeat = undefined;
    if (entry.signal !== undefined && entry.onAbort !== undefined)
      entry.signal.removeEventListener("abort", entry.onAbort);
  }

  #report(entry: QueuedRequest, message: string): void {
    this.#reportUpdate(entry, {
      phase: "hopper_request",
      completed: 0,
      total: 1,
      message,
    });
  }

  #reportUpdate(entry: QueuedRequest, update: ProgressUpdate): void {
    try {
      void Promise.resolve(entry.progress?.report(update)).catch(
        (cause: unknown) => {
          // best-effort cleanup: progress rejection bookkeeping only.
          void cause;
        },
      );
    } catch (cause: unknown) {
      // Progress observation cannot change the request outcome.
      void cause;
    }
  }
}

const withRequestContext = (
  error: HopperRequestFailure,
  entry: QueuedRequest,
): HopperRequestFailure => {
  if (error instanceof HopperProcessError)
    return new HopperProcessError(error.exitCode, {
      ...error,
      cause: error.cause,
      operation: error.operation ?? entry.method,
      requestId: error.requestId ?? entry.id,
      stage:
        error.operation === undefined && error.stage === "connection"
          ? hopperOperationStage(entry.method)
          : error.stage,
    });
  if (error instanceof HopperRemoteError)
    return new HopperRemoteError(error.code, error.safeMessage, {
      ...error,
      cause: error.cause,
      operation: error.operation ?? entry.method,
      requestId: error.requestId ?? entry.id,
    });
  return error;
};
