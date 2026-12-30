import { addAbortListener } from "node:events";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import WebSocket, { type RawData } from "ws";
import { isUtf8 } from "node:buffer";

import { cancelledBy, carriedReason } from "../domain/analysisErrorCore.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { RetryableClose } from "../kernel/RetryableClose.js";
import { CdpCommandRejection } from "./CdpCommandRejection.js";
import {
  admitCdpReply,
  assertCdpCommand,
  cdpDomainDisableFor,
  type CdpCommand,
  type CdpCommandParams,
  type CdpCommandResult,
  type CdpDomainDisableCommand,
} from "./protocol/CdpCommands.js";
import {
  assertCdpEvent,
  registeredCdpEvent,
  type CdpEventName,
  type CdpRegisteredEvent,
  type CdpRegisteredEventOf,
} from "./protocol/CdpEvents.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";
import {
  cdpCleanupGraceExpired,
  cdpCommandDeadlineRecovery,
  cdpCommandTimeoutIsSelectable,
  cdpCommandTimeoutUnrelatedControl,
  DEFAULT_CDP_COMMAND_TIMEOUT_MS,
  noRuntimeOverrideSentence,
} from "../domain/browserDeadline.js";
import { safeParseJson } from "../domain/safeJson.js";
import { WEB_RUNTIME_LIMITS } from "../domain/webRuntime.js";
import { isRecord } from "../kernel/isRecord.js";

const MAX_WEBSOCKET_PAYLOAD_BYTES = 0x7fff_ffff;

export interface CdpEvent {
  readonly method: string;
  readonly params: unknown;
  readonly sessionId?: string | undefined;
}

export interface CdpReceivedEvent {
  readonly domain: string;
  readonly sessionId?: string | undefined;
  readonly registered: CdpRegisteredEvent | undefined;
}

export const receiveCdpEvent = ({
  method,
  params,
  sessionId,
}: CdpEvent): CdpReceivedEvent => ({
  domain: method.split(".", 1)[0] ?? method,
  ...(sessionId === undefined ? {} : { sessionId }),
  registered: registeredCdpEvent(method, params),
});

export interface CdpTransportEvent extends CdpReceivedEvent {
  readonly wireBytes: number;
}

interface PendingCommand {
  readonly method: string;
  readonly operation: BrowserObservationOperation;
  readonly sessionId?: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: AnalysisError) => void;
  readonly dispose: () => void;
  readonly reschedule: (timeoutMs: number) => void;
}

type DisconnectReason = "disconnected" | "payload_limit";

type ProtocolFailure =
  | { readonly kind: "listener"; readonly cause: unknown }
  | { readonly kind: "wire"; readonly cause?: unknown };

class CdpTransportCore {
  readonly #pending = new Map<number, PendingCommand>();
  readonly #listeners = new Set<(event: CdpTransportEvent) => void>();
  readonly #disconnectListeners = new Set<(reason: DisconnectReason) => void>();
  readonly #protocolFailureListeners = new Set<() => void>();
  #nextId = 1;
  readonly #closeAttempt = new RetryableClose();
  #disconnection: DisconnectReason | undefined;
  #protocolFailure: ProtocolFailure | undefined;

  constructor(
    private readonly socket: WebSocket,
    private readonly maxPayloadBytes: number,
  ) {
    socket.on("message", (data) => this.#receive(data));
    socket.on("close", () => this.#disconnect());
    socket.on("error", (cause) =>
      this.#disconnect(
        isRecord(cause) && cause.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH"
          ? "payload_limit"
          : "disconnected",
      ),
    );
  }

  isReusable(): boolean {
    return (
      this.#disconnection === undefined &&
      this.#protocolFailure === undefined &&
      this.socket.readyState === WebSocket.OPEN
    );
  }

  onEvent(listener: (event: CdpTransportEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onDisconnect(
    operation: BrowserObservationOperation,
    listener: (error: BrowserObservationError) => void,
  ): () => void {
    if (this.#disconnection !== undefined) {
      listener(this.#transportError(this.#disconnection, operation));
      return () => undefined;
    }
    const wrapped = (reason: DisconnectReason): void => {
      listener(this.#transportError(reason, operation));
    };
    this.#disconnectListeners.add(wrapped);
    return () => this.#disconnectListeners.delete(wrapped);
  }

  onProtocolFailure(
    operation: BrowserObservationOperation,
    listener: (error: BrowserObservationError) => void,
  ): () => void {
    if (this.#protocolFailure !== undefined) {
      listener(this.#transportError("protocol_error", operation));
      return () => undefined;
    }
    const wrapped = (): void => {
      listener(this.#transportError("protocol_error", operation));
    };
    this.#protocolFailureListeners.add(wrapped);
    return () => this.#protocolFailureListeners.delete(wrapped);
  }

  reschedulePending(ids: ReadonlySet<number>, timeoutMs: number): void {
    for (const id of ids) this.#pending.get(id)?.reschedule(timeoutMs);
  }

  async send(
    method: string,
    params: Readonly<Record<string, unknown>>,
    sessionId: string | undefined,
    signal: AbortSignal | undefined,
    context: {
      readonly operation: BrowserObservationOperation;
      readonly commandTimeoutMs: () => number;
      readonly deadlineKind: () => "command" | "cleanup";
      readonly scopedIds: Set<number>;
    },
  ): Promise<unknown> {
    const { operation } = context;
    if (
      this.#protocolFailure !== undefined &&
      (this.#protocolFailure.kind === "wire" ||
        context.deadlineKind() !== "cleanup")
    )
      throw this.#transportError("protocol_error", operation);
    if (
      this.#disconnection !== undefined ||
      this.socket.readyState !== WebSocket.OPEN
    )
      throw this.#transportError(
        this.#disconnection ?? "disconnected",
        operation,
      );
    if (signal?.aborted === true) throw cancelledBy(operation, signal);
    const id = this.#nextId;
    this.#nextId += 1;
    const message = JSON.stringify({
      id,
      method,
      params,
      ...(sessionId === undefined ? {} : { sessionId }),
    });
    return await new Promise((resolve, reject) => {
      const onAbort = (): void => {
        const pending = this.#pending.get(id);
        if (pending === undefined) return;
        this.#complete(id, pending);
        reject(cancelledBy(operation, carriedReason(signal?.reason)));
      };
      const failTimeout = (): void => {
        const pending = this.#pending.get(id);
        if (pending === undefined) return;
        this.#complete(id, pending);
        if (context.deadlineKind() === "cleanup") {
          const detail = cdpCleanupGraceExpired();
          reject(
            new BrowserObservationError(operation, "timeout", {
              detail,
              remediationAction: detail,
            }),
          );
          return;
        }
        const timeoutMs = context.commandTimeoutMs();
        const recovery = cdpCommandDeadlineRecovery(
          timeoutMs,
          "command",
          method,
          cdpCommandTimeoutIsSelectable(operation),
        );
        reject(
          new BrowserObservationError(operation, "timeout", {
            detail: recovery.userMessage,
            ...(recovery.limit !== undefined
              ? {
                  limit: recovery.limit,
                  deadlineRecoveryContext: recovery.deadlineRecoveryContext,
                }
              : { remediationAction: recovery.remediationAction }),
          }),
        );
      };
      let timer = setTimeout(failTimeout, context.commandTimeoutMs());
      const listener =
        signal === undefined ? undefined : addAbortListener(signal, onAbort);
      context.scopedIds.add(id);
      this.#pending.set(id, {
        method,
        operation,
        ...(sessionId === undefined ? {} : { sessionId }),
        resolve,
        reject,
        reschedule: (timeoutMs: number): void => {
          clearTimeout(timer);
          timer = setTimeout(failTimeout, timeoutMs);
        },
        dispose: () => {
          context.scopedIds.delete(id);
          clearTimeout(timer);
          listener?.[Symbol.dispose]();
        },
      });
      this.socket.send(message, (error) => {
        if (error === undefined || error === null) return;
        const pending = this.#pending.get(id);
        if (pending === undefined) return;
        this.#complete(id, pending);
        reject(
          new BrowserObservationError(operation, "disconnected", {
            cause: error,
          }),
        );
      });
    });
  }

  close(operation: BrowserObservationOperation): Promise<void> {
    return this.#closeAttempt.run(() => this.#closeTransport(operation));
  }

  async #closeTransport(operation: BrowserObservationOperation): Promise<void> {
    this.#disconnect("disconnected");
    if (socketIsClosed(this.socket)) return;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let fallbackStarted = false;
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (cause?: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
        this.socket.off("close", onClose);
        if (cause === undefined) resolve();
        else reject(cause);
      };
      const onClose = (): void => finish();
      const forceClose = (gracefulFailure?: unknown): void => {
        if (settled || fallbackStarted) return;
        fallbackStarted = true;
        clearTimeout(timer);
        if (socketIsClosed(this.socket)) {
          finish();
          return;
        }
        try {
          this.socket.terminate();
        } catch (cause: unknown) {
          gracefulFailure =
            gracefulFailure === undefined
              ? cause
              : new AggregateError(
                  [gracefulFailure, cause],
                  "Graceful and forced CDP WebSocket close both failed.",
                  { cause: gracefulFailure },
                );
        }
        if (socketIsClosed(this.socket)) finish();
        else {
          fallbackTimer = setTimeout(() => {
            if (socketIsClosed(this.socket)) {
              finish();
              return;
            }
            finish(
              gracefulFailure ??
                new BrowserObservationError(operation, "cleanup_failed", {
                  detail: "REA could not confirm release of its CDP WebSocket.",
                }),
            );
          }, 1_000);
        }
      };
      const timer = setTimeout(() => forceClose(), 1_000);
      this.socket.once("close", onClose);
      try {
        this.socket.close();
      } catch (closeCause: unknown) {
        forceClose(closeCause);
      }
    });
  }

  #receive(data: RawData): void {
    if (
      this.#disconnection !== undefined ||
      this.#protocolFailure?.kind === "wire"
    )
      return;
    const bytes = rawBytes(data);
    if (!isUtf8(bytes)) {
      this.#failProtocol();
      return;
    }
    const parsed = safeParseJson(bytes.toString("utf8"));
    if (!parsed.ok) {
      this.#failProtocol();
      return;
    }
    const message: unknown = parsed.value;
    if (!isRecord(message)) {
      this.#failProtocol();
      return;
    }
    if ("id" in message) {
      if (
        typeof message.id !== "number" ||
        !Number.isSafeInteger(message.id) ||
        message.id < 1
      ) {
        this.#failProtocol();
        return;
      }
      this.#receiveResponse(message, message.id);
      return;
    }
    if (
      typeof message.method !== "string" ||
      message.method.length === 0 ||
      ("params" in message && !isRecord(message.params)) ||
      ("sessionId" in message && typeof message.sessionId !== "string")
    ) {
      this.#failProtocol();
      return;
    }
    const event: CdpTransportEvent = {
      ...receiveCdpEvent({
        method: message.method,
        params: "params" in message ? message.params : {},
        ...(typeof message.sessionId === "string"
          ? { sessionId: message.sessionId }
          : {}),
      }),
      wireBytes: bytes.byteLength,
    };
    if (this.#protocolFailure !== undefined) return;
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch (cause: unknown) {
        this.#failProtocol({ kind: "listener", cause });
        return;
      }
    }
  }

  #failProtocol(
    failure: ProtocolFailure = { ...this.#protocolFailure, kind: "wire" },
  ): void {
    this.#protocolFailure = failure;
    this.#rejectPending("protocol_error");
    const listeners = [...this.#protocolFailureListeners];
    this.#protocolFailureListeners.clear();
    for (const listener of listeners) listener();
  }

  #receiveResponse(message: Record<string, unknown>, id: number): void {
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    const hasResult = "result" in message;
    const hasError = "error" in message;
    const detachedSessionError =
      pending.sessionId !== undefined &&
      !("sessionId" in message) &&
      hasError &&
      isRecord(message.error) &&
      message.error.code === -32_001 &&
      message.error.message === "Session with given id not found.";
    if (
      (pending.sessionId === undefined
        ? "sessionId" in message
        : message.sessionId !== pending.sessionId && !detachedSessionError) ||
      hasResult === hasError
    ) {
      this.#failProtocol();
      return;
    }
    if (hasResult) {
      if (!isRecord(message.result)) {
        this.#failProtocol();
        return;
      }
      this.#complete(id, pending);
      pending.resolve(message.result);
      return;
    }
    const reported = message.error;
    if (
      !isRecord(reported) ||
      typeof reported.code !== "number" ||
      !Number.isSafeInteger(reported.code) ||
      typeof reported.message !== "string"
    ) {
      this.#failProtocol();
      return;
    }
    this.#complete(id, pending);
    pending.reject(
      new CdpCommandRejection(
        pending.operation,
        pending.method,
        reported.code,
        reported.message,
      ),
    );
  }

  #complete(id: number, pending: PendingCommand): void {
    pending.dispose();
    this.#pending.delete(id);
  }

  #rejectPending(reason: DisconnectReason | "protocol_error"): void {
    for (const [id, pending] of this.#pending) {
      this.#complete(id, pending);
      pending.reject(this.#transportError(reason, pending.operation));
    }
  }

  #disconnect(reason: DisconnectReason = "disconnected"): void {
    if (this.#disconnection !== undefined) return;
    this.#disconnection = reason;
    this.#rejectPending(reason);
    for (const listener of this.#disconnectListeners) listener(reason);
    this.#disconnectListeners.clear();
  }

  #transportError(
    reason: DisconnectReason | "protocol_error",
    operation: BrowserObservationOperation,
  ): BrowserObservationError {
    if (reason === "payload_limit")
      return new BrowserObservationError(operation, reason, {
        detail: noRuntimeOverrideSentence(
          `CDP message exceeded the ${String(this.maxPayloadBytes)} byte protocol budget.`,
          cdpCommandTimeoutUnrelatedControl(operation),
        ),
      });
    return new BrowserObservationError(
      operation,
      reason,
      reason === "protocol_error" ? this.#protocolFailure : undefined,
    );
  }
}

export class CdpConnection {
  readonly #scopedPendingIds = new Set<number>();
  #commandTimeoutMs: number;
  #deadlineKind: "command" | "cleanup" = "command";
  #targetDomains:
    | {
        readonly sessionId: string | undefined;
        readonly disable: Set<CdpDomainDisableCommand>;
      }
    | undefined;

  readonly #transportRoot: CdpConnection;
  private readonly core: CdpTransportCore;

  private constructor(
    transport: CdpTransportCore | CdpConnection,
    private readonly operation: BrowserObservationOperation,
    commandTimeoutMs: number,
  ) {
    if (transport instanceof CdpConnection) {
      this.#transportRoot = transport.transportRoot;
      this.core = transport.core;
    } else {
      this.#transportRoot = this;
      this.core = transport;
    }
    this.#commandTimeoutMs = commandTimeoutMs;
  }

  get transportRoot(): CdpConnection {
    return this.#transportRoot;
  }

  isReusable(): boolean {
    return this.#deadlineKind === "command" && this.core.isReusable();
  }

  withOperation(
    operation: BrowserObservationOperation,
    commandTimeoutMs: number,
  ): CdpConnection {
    return new CdpConnection(this, operation, commandTimeoutMs);
  }

  static async connect(
    url: string,
    operation: BrowserObservationOperation,
    signal?: AbortSignal,
    limits?: {
      readonly maxPayloadBytes?: number;
      readonly commandTimeoutMs?: number;
      readonly handshakeTimeoutMs?: number;
    },
    onConnected?: (connection: CdpConnection) => void,
  ): Promise<CdpConnection> {
    if (signal?.aborted === true) throw cancelledBy(operation, signal);
    const maxPayloadBytes =
      limits?.maxPayloadBytes ?? WEB_RUNTIME_LIMITS.protocolBytes;
    const commandTimeoutMs =
      limits?.commandTimeoutMs ?? DEFAULT_CDP_COMMAND_TIMEOUT_MS;
    const handshakeTimeoutMs = limits?.handshakeTimeoutMs ?? commandTimeoutMs;
    if (
      !Number.isSafeInteger(maxPayloadBytes) ||
      maxPayloadBytes <= 0 ||
      maxPayloadBytes > MAX_WEBSOCKET_PAYLOAD_BYTES
    )
      throw new RangeError(
        `CDP maxPayloadBytes must be a positive safe integer no greater than ${String(MAX_WEBSOCKET_PAYLOAD_BYTES)}.`,
      );
    const socket = new WebSocket(url, {
      handshakeTimeout: 0,
      maxPayload: maxPayloadBytes,
      perMessageDeflate: false,
    });
    const core = new CdpTransportCore(socket, maxPayloadBytes);
    const connection = new CdpConnection(core, operation, commandTimeoutMs);
    try {
      onConnected?.(connection);
    } catch (cause: unknown) {
      await connection.close();
      throw cause;
    }
    try {
      await waitForOpen(socket, operation, signal, handshakeTimeoutMs);
    } catch (cause: unknown) {
      if (onConnected === undefined) {
        try {
          await connection.close();
        } catch (cleanupCause: unknown) {
          throw new AggregateError(
            [cause, cleanupCause],
            "CDP WebSocket handshake failed and its transport cleanup is incomplete.",
            { cause },
          );
        }
      }
      throw cause;
    }
    return connection;
  }

  onEvent(listener: (event: CdpTransportEvent) => void): () => void {
    return this.core.onEvent(listener);
  }

  onRegisteredEvent<E extends CdpEventName>(
    method: E,
    listener: (
      registered: CdpRegisteredEventOf<E>,
      event: CdpTransportEvent,
    ) => void,
  ): () => void {
    assertCdpEvent(method, this.operation);
    return this.core.onEvent((event) => {
      if (event.registered?.method === method)
        listener(event.registered as CdpRegisteredEventOf<E>, event);
    });
  }

  onDisconnect(listener: (error: BrowserObservationError) => void): () => void {
    return this.core.onDisconnect(this.operation, listener);
  }

  onProtocolFailure(
    listener: (error: BrowserObservationError) => void,
  ): () => void {
    return this.core.onProtocolFailure(this.operation, listener);
  }

  trackTargetDomains(
    sessionId: string | undefined,
  ): ReadonlySet<CdpDomainDisableCommand> {
    const disable = new Set<CdpDomainDisableCommand>();
    this.#targetDomains = { sessionId, disable };
    return disable;
  }

  selectCommandTimeout(timeoutMs: number): void {
    if (this.#deadlineKind === "cleanup") return;
    this.#commandTimeoutMs = timeoutMs;
  }

  beginCleanupGrace(timeoutMs: number): void {
    this.#deadlineKind = "cleanup";
    this.#commandTimeoutMs = timeoutMs;
    this.core.reschedulePending(this.#scopedPendingIds, timeoutMs);
  }

  async send<M extends CdpCommand>(
    method: M,
    params?: CdpCommandParams<M>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<CdpCommandResult<M>> {
    assertCdpCommand(method, this.operation);
    const targetDomains = this.#targetDomains;
    if (targetDomains !== undefined && targetDomains.sessionId === sessionId) {
      const disable = cdpDomainDisableFor(method);
      if (disable !== undefined) targetDomains.disable.add(disable);
    }
    const reply = await this.core.send(
      method,
      params ?? {},
      sessionId,
      signal,
      {
        operation: this.operation,
        commandTimeoutMs: () => this.#commandTimeoutMs,
        deadlineKind: () => this.#deadlineKind,
        scopedIds: this.#scopedPendingIds,
      },
    );
    return admitCdpReply(method, reply, this.operation);
  }

  /** Close only REA's socket; never close the browser or selected page. */
  close(): Promise<void> {
    return this.core.close(this.operation);
  }
}

const socketIsClosed = (socket: WebSocket): boolean =>
  socket.readyState === WebSocket.CLOSED;

const rawBytes = (data: RawData): Buffer =>
  Array.isArray(data)
    ? Buffer.concat(data)
    : Buffer.isBuffer(data)
      ? data
      : Buffer.from(data);

const waitForOpen = async (
  socket: WebSocket,
  operation: BrowserObservationOperation,
  signal: AbortSignal | undefined,
  handshakeTimeoutMs: number,
): Promise<void> =>
  await new Promise((resolve, reject) => {
    const onOpen = (): void => {
      cleanup();
      resolve();
    };
    const onFailure = (cause: unknown): void => {
      cleanup();
      reject(
        new BrowserObservationError(operation, "endpoint_unreachable", {
          cause,
        }),
      );
    };
    const onClose = (code: number, reason: Buffer): void => {
      onFailure(
        new Error(
          `CDP WebSocket closed before opening (${code}: ${reason.toString("utf8")})`,
        ),
      );
    };
    const onAbort = (): void => {
      cleanup();
      terminateSocket(socket);
      reject(cancelledBy(operation, carriedReason(signal?.reason)));
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("open", onOpen);
      socket.off("error", onFailure);
      socket.off("close", onClose);
      listener?.[Symbol.dispose]();
    };
    const boundedTimeoutMs = Math.min(
      MAX_NODE_TIMER_DELAY_MS,
      handshakeTimeoutMs,
    );
    const timer = setTimeout(() => {
      terminateSocket(socket);
      cleanup();
      const recovery = cdpCommandDeadlineRecovery(
        boundedTimeoutMs,
        "handshake",
        undefined,
        cdpCommandTimeoutIsSelectable(operation),
      );
      reject(
        new BrowserObservationError(operation, "timeout", {
          detail: recovery.userMessage,
          ...(recovery.limit !== undefined
            ? {
                limit: recovery.limit,
                deadlineRecoveryContext: recovery.deadlineRecoveryContext,
              }
            : { remediationAction: recovery.remediationAction }),
        }),
      );
    }, boundedTimeoutMs);
    socket.once("open", onOpen);
    socket.once("error", onFailure);
    socket.once("close", onClose);
    const listener =
      signal === undefined ? undefined : addAbortListener(signal, onAbort);
    if (signal?.aborted === true) onAbort();
  });

const terminateSocket = (socket: WebSocket): void => {
  try {
    socket.terminate();
  } catch {
    // The owning connection remains registered and will retry bounded close.
  }
};
