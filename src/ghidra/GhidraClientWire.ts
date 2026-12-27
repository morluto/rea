import { addAbortListener } from "node:events";
import type { Socket } from "node:net";

import {
  admitBridgeRequestLimit,
  bridgeRequestOversizeError,
  type BridgeMaxRequestBytes,
} from "../config/bridgeMaxRequestBytes.js";
import {
  admitBridgeReplyLimit,
  DEFAULT_BRIDGE_MAX_REPLY,
  type BridgeMaxReplyBytes,
} from "../config/bridgeMaxReplyBytes.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import { err, ok, type Result } from "../domain/result.js";
import type { ConfigurationError } from "../domain/configurationErrors.js";
import type { Logger } from "pino";
import {
  type PendingOperations,
  validatePendingOperationTimeout,
} from "../process/PendingOperations.js";
import type {
  GhidraAdmittedLimits,
  GhidraRequestOptions,
} from "./GhidraClientTypes.js";
import type {
  GhidraSessionError,
  GhidraSessionFailureFactory,
} from "./GhidraSessionError.js";

export interface GhidraWireOptions {
  readonly getSocket: () => Socket | undefined;
  readonly getToken: () => string | undefined;
  readonly nextId: () => number;
  readonly pending: PendingOperations<
    number,
    Result<JsonValue, GhidraSessionError>
  >;
  readonly logger: Logger;
  readonly failure: GhidraSessionFailureFactory;
  readonly bridgeMaxRequestBytes: BridgeMaxRequestBytes;
  readonly bridgeMaxReplyBytes: BridgeMaxReplyBytes;
}

const fittingReadAhead = (
  names: readonly string[],
  availableBytes: number,
): readonly string[] => {
  let remaining =
    availableBytes - Buffer.byteLength(',"decompile_read_ahead":[]') + 1;
  const end = names.findIndex((name) => {
    remaining -= jsonValueByteLength(name, remaining) + 1;
    return remaining < 0;
  });
  return end === -1 ? names : names.slice(0, end);
};

export class GhidraWire {
  readonly #options: GhidraWireOptions;
  #replyLimit: BridgeMaxReplyBytes = DEFAULT_BRIDGE_MAX_REPLY;
  readonly #inFlightReplyLimits = new Map<number, BridgeMaxReplyBytes>();
  #sessionLimits: GhidraAdmittedLimits | undefined;

  constructor(options: GhidraWireOptions) {
    this.#options = options;
  }

  replyLimit(): BridgeMaxReplyBytes {
    let selected: BridgeMaxReplyBytes | undefined;
    for (const limit of this.#inFlightReplyLimits.values())
      if (selected === undefined || limit.maximumBytes > selected.maximumBytes)
        selected = limit;
    return selected ?? this.#replyLimit;
  }

  admitLimits(): Result<GhidraAdmittedLimits, GhidraSessionError> {
    const requestLimit = admitBridgeRequestLimit(
      this.#options.bridgeMaxRequestBytes,
    );
    if (!requestLimit.ok) return err(this.#refused(requestLimit.error));
    const replyLimit = admitBridgeReplyLimit(this.#options.bridgeMaxReplyBytes);
    if (!replyLimit.ok) return err(this.#refused(replyLimit.error));
    return ok({
      requestLimit: requestLimit.value,
      replyLimit: replyLimit.value,
    });
  }

  /**
   * Admit the ceilings a session starts with and keep them for its cleanup.
   * Cleanup must not depend on the current settings: an override reset after
   * startup can expose a malformed launch seed, and refusing the checkpoint or
   * shutdown request then would leave the JVM and its files behind.
   */
  admitSessionLimits(): Result<GhidraAdmittedLimits, GhidraSessionError> {
    const limits = this.admitLimits();
    if (limits.ok) this.#sessionLimits = limits.value;
    return limits;
  }

  sessionLimits(): GhidraAdmittedLimits | undefined {
    return this.#sessionLimits;
  }

  #refused(cause: ConfigurationError): GhidraSessionError {
    return this.#options.failure("admission", cause.message, cause, {
      configurationFailure: cause,
    });
  }

  async request(
    method: string,
    params: JsonValue,
    options: GhidraRequestOptions,
  ): Promise<Result<JsonValue, GhidraSessionError>> {
    const socket = this.#options.getSocket();
    const token = this.#options.getToken();
    if (socket === undefined || socket.destroyed || token === undefined)
      return err(
        this.#options.failure("process", "Ghidra bridge is unavailable"),
      );
    if (options.signal?.aborted === true)
      return err(this.#cancelled(options.signal));
    const id = this.#options.nextId();
    if (options.timeoutMs !== undefined && options.timeoutMs <= 0)
      return err(
        this.#options.failure(
          "timeout",
          "Ghidra request deadline elapsed",
          undefined,
          { timeoutMs: options.timeoutMs },
        ),
      );
    const timeoutMs = options.timeoutMs;
    validatePendingOperationTimeout(timeoutMs);
    const limits =
      options.limits === undefined ? this.admitLimits() : ok(options.limits);
    if (!limits.ok) return limits;
    const { requestLimit, replyLimit } = limits.value;
    const payloadValue = {
      id,
      token,
      method,
      params:
        method === "list_procedures" &&
        params !== null &&
        typeof params === "object" &&
        !Array.isArray(params) &&
        params.export_body_metadata === true
          ? {
              ...params,
              export_body_metadata: replyLimit.maximumBytes,
            }
          : params,
      ...(options.decompileTimeoutSeconds === undefined
        ? {}
        : { decompile_timeout_seconds: options.decompileTimeoutSeconds }),
      ...(options.valueFlowLimits === undefined
        ? {}
        : { value_flow_limits: options.valueFlowLimits }),
      ...(options.decompileMaxPayloadMiB === undefined
        ? {}
        : { decompile_max_payload_mib: options.decompileMaxPayloadMiB }),
    };
    const payloadBytes = jsonValueByteLength(
      payloadValue,
      requestLimit.maximumBytes,
    );
    if (payloadBytes > requestLimit.maximumBytes) {
      const oversize = bridgeRequestOversizeError(
        method,
        requestLimit,
        { bytesAtLeast: payloadBytes },
        "Ghidra",
      );
      return err(
        this.#options.failure("admission", oversize.message, oversize),
      );
    }
    const readAhead = fittingReadAhead(
      options.decompileReadAhead ?? [],
      requestLimit.maximumBytes - payloadBytes,
    );
    const payload = JSON.stringify(
      readAhead.length === 0
        ? payloadValue
        : { ...payloadValue, decompile_read_ahead: readAhead },
    );
    // Ownership of background work moves only with a frame that passed
    // admission. An oversized hint never reaches the socket and must not
    // replace the previous owner.
    options.onAdmitted?.(id, readAhead.length);
    this.#replyLimit = replyLimit;
    this.#inFlightReplyLimits.set(id, replyLimit);
    const response = this.#options.pending.wait(id, {
      ...(timeoutMs === undefined
        ? {}
        : {
            timeoutMs,
            timeoutValue: () =>
              err(
                this.#options.failure(
                  "timeout",
                  "Ghidra bridge request timed out",
                  undefined,
                  { timeoutMs },
                ),
              ),
          }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      cancelledValue: () => err(this.#cancelled(options.signal)),
    });
    const onInterrupt = (): void => {
      if (!this.#options.pending.has(id) || socket.destroyed) return;
      socket.write(
        `${JSON.stringify({
          id: this.#options.nextId(),
          token,
          method: "cancel",
          params: { request_id: id },
        })}\n`,
      );
    };
    const subscription =
      options.interrupt && addAbortListener(options.interrupt, onInterrupt);
    socket.write(`${payload}\n`, (cause) => {
      if (cause !== undefined && cause !== null)
        this.#options.pending.settle(
          id,
          err(
            this.#options.failure(
              "process",
              "Ghidra bridge write failed",
              cause,
            ),
          ),
        );
    });
    const result = await response.finally(() => {
      subscription?.[Symbol.dispose]();
      this.#inFlightReplyLimits.delete(id);
    });
    this.#options.logger[result.ok ? "debug" : "warn"](
      { method, status: result.ok ? "ok" : "error" },
      "Ghidra bridge request completed",
    );
    return result;
  }

  abandonReadAhead(): void {
    const socket = this.#options.getSocket();
    const token = this.#options.getToken();
    if (socket === undefined || socket.destroyed || token === undefined) return;
    socket.write(
      `${JSON.stringify({
        id: this.#options.nextId(),
        token,
        method: "abandon_decompile_read_ahead",
        params: {},
      })}\n`,
    );
  }

  #cancelled(signal: AbortSignal | undefined): GhidraSessionError {
    return this.#options.failure(
      "cancelled",
      "Ghidra request was cancelled",
      signal?.reason,
      signal === undefined ? {} : { cancellation: { reason: signal.reason } },
    );
  }
}
