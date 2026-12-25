import { addAbortListener } from "node:events";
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
import type { BridgeRequestActivity } from "../providers/BridgeRequestActivity.js";
import { SerialBridgeRequests } from "../providers/SerialBridgeRequests.js";
import type { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import { isAborted } from "../domain/analysisErrorCore.js";
import { err, type Result } from "../domain/result.js";

export type HopperRequestFailure =
  | HopperError
  | AnalysisResourceConstraintError;
type HopperRequestResult = Result<JsonValue, HopperRequestFailure>;

interface HopperRequestQueueOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly progress?: ProgressReporter;
  readonly requestLimit?: BridgeMaxRequestBytes;
  readonly replyLimit?: BridgeMaxReplyBytes;
}

type HopperWireStage = "queued" | "sent" | "replied";

type HopperCallerState = "waiting" | "settled" | HopperAbandonment["kind"];
type HopperAbandonment =
  | { readonly kind: "cancelled" }
  | { readonly kind: "timed_out"; readonly timeoutMs: number };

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
  abortListener: Disposable | undefined;
  callerState: HopperCallerState;
  stage: HopperWireStage;
  startedAt: number | undefined;
  heartbeat: NodeJS.Timeout | undefined;
  deadline: NodeJS.Timeout | undefined;
  readonly deadlineAt: number | undefined;
  readonly timeoutMs: number | undefined;
}

export class HopperRequestQueue {
  readonly #queue = new SerialBridgeRequests<QueuedRequest>((entry) =>
    this.#start(entry),
  );

  constructor(private readonly send: RequestSender) {}

  run(
    id: number,
    method: string,
    params: JsonValue,
    options: HopperRequestQueueOptions,
  ): Promise<HopperRequestResult> {
    if (isAborted(options.signal))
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
    return new Promise((resolve) => {
      const entry: QueuedRequest = {
        id,
        method,
        params,
        requestLimit: options.requestLimit,
        replyLimit: options.replyLimit,
        signal: options.signal,
        progress: options.progress,
        resolve,
        abortListener: undefined,
        callerState: "waiting",
        stage: "queued",
        startedAt: undefined,
        heartbeat: undefined,
        deadline: undefined,
        deadlineAt:
          timeoutMs === undefined ? undefined : performance.now() + timeoutMs,
        timeoutMs,
      };
      if (entry.signal !== undefined)
        entry.abortListener = addAbortListener(entry.signal, () =>
          this.#abandon(entry, { kind: "cancelled" }),
        );
      if (timeoutMs !== undefined)
        entry.deadline = setTimeout(
          () => this.#abandon(entry, { kind: "timed_out", timeoutMs }),
          timeoutMs,
        );
      this.#queue.enqueue(entry, (ahead) =>
        this.#report(
          entry,
          `${method} queued behind ${String(ahead)} Hopper request(s)`,
        ),
      );
    });
  }

  accept(id: number, result: HopperRequestResult): boolean {
    const entry = this.#queue.active;
    if (entry === undefined || entry.id !== id) return false;
    this.#expireIfElapsed(entry);
    entry.stage = "replied";
    this.#settleCaller(
      entry,
      result.ok ? result : err(withRequestContext(result.error, entry)),
      "settled",
    );
    this.#queue.release(entry);
    return true;
  }

  acceptEvent(event: HopperBridgeEvent): boolean {
    const entry = this.#queue.active;
    if (entry === undefined || entry.id !== event.id) return false;
    if (event.event.type === "progress" && entry.callerState === "waiting") {
      if (event.event.terminal === true) this.#clearHeartbeat(entry);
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

  failActive(error: HopperRequestFailure): boolean {
    const active = this.#queue.active;
    if (active === undefined || active.stage !== "sent") return false;
    return this.accept(active.id, err(error));
  }

  failAll(error: HopperRequestFailure): void {
    const waiting = this.#queue.takeWaiting();
    const active = this.#queue.active;
    if (active !== undefined) {
      this.#settleCaller(
        active,
        err(withRequestContext(error, active)),
        "settled",
      );
      this.#queue.release(active);
    }
    for (const entry of waiting)
      this.#settleCaller(
        entry,
        err(withRequestContext(error, entry)),
        "settled",
      );
  }

  activity(): BridgeRequestActivity | null {
    const active = this.#queue.active;
    if (
      active === undefined ||
      active.startedAt === undefined ||
      active.callerState === "settled"
    )
      return null;
    return {
      requestId: active.id,
      operation: active.method,
      elapsedMs: Math.max(0, Math.round(performance.now() - active.startedAt)),
      callerState: active.callerState,
      queuedRequests: this.#queue.waiting.length,
    };
  }

  hasQueued(id: number): boolean {
    return this.#queue.waiting.some((entry) => entry.id === id);
  }

  #start(entry: QueuedRequest): void {
    if (this.#expireIfElapsed(entry)) {
      this.#queue.release(entry);
      return;
    }
    if (isAborted(entry.signal)) {
      this.#abandon(entry, { kind: "cancelled" });
      this.#queue.release(entry);
      return;
    }
    entry.startedAt = performance.now();
    this.#report(entry, `${entry.method} started on Hopper's serial bridge`);
    this.#expireIfElapsed(entry);
    if (this.#queue.active !== entry || entry.callerState !== "waiting") {
      this.#queue.release(entry);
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

  #abandon(entry: QueuedRequest, reason: HopperAbandonment): void {
    if (entry.callerState !== "waiting") return;
    const requestSent = entry.stage === "sent";
    if (this.#queue.active !== entry) this.#queue.removeWaiting(entry);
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
    this.#clearHeartbeat(entry);
    entry.abortListener?.[Symbol.dispose]();
    entry.abortListener = undefined;
    entry.resolve(result);
  }

  #clearHeartbeat(entry: QueuedRequest): void {
    if (entry.heartbeat !== undefined) clearInterval(entry.heartbeat);
    entry.heartbeat = undefined;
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
          void cause;
        },
      );
    } catch (cause: unknown) {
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
      selectorRecovery: error.selectorRecovery,
      cause: error.cause,
      operation: error.operation ?? entry.method,
      requestId: error.requestId ?? entry.id,
    });
  return error;
};
