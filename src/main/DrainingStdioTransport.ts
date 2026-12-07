import { PassThrough, type Readable, type Writable } from "node:stream";
import {
  isJSONRPCErrorResponse,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type MessageExtraInfo,
  type RequestId,
  type Transport,
  type TransportSendOptions,
} from "@modelcontextprotocol/server";
import {
  StdioServerTransport,
  serveStdio,
} from "@modelcontextprotocol/server/stdio";
import type { McpServe } from "./types.js";

/** Upper bound on draining already-admitted stdio requests after stdin EOF. */
export const STDIO_EOF_DRAIN_TIMEOUT_MS = 30_000;

/**
 * Stdio transport that drains already-admitted JSON-RPC requests when `stdin`
 * reaches EOF, while still closing immediately on explicit owner `close()`
 * (such as `SIGINT`/`SIGTERM`).
 */
export class DrainingStdioTransport implements Transport {
  private readonly stdin: Readable;
  private readonly proxyInput = new PassThrough();
  private readonly inner: StdioServerTransport;
  private readonly drainTimeoutMs: number;
  private readonly onDrainTimeout: ((pendingCount: number) => void) | undefined;
  private readonly pendingCounts = new Map<RequestId, number>();
  private readonly sendingCounts = new Map<RequestId, number>();
  private activeSends = 0;
  private started = false;
  private closed = false;
  private stdinEnded = false;
  private drainTimer: ReturnType<typeof setTimeout> | undefined;

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage, extra?: MessageExtraInfo) => void;

  constructor(
    stdin: Readable = process.stdin,
    stdout: Writable = process.stdout,
    options?: {
      readonly maxBufferSize?: number;
      readonly drainTimeoutMs?: number;
      readonly onDrainTimeout?: (pendingCount: number) => void;
    },
  ) {
    this.stdin = stdin;
    this.drainTimeoutMs = options?.drainTimeoutMs ?? STDIO_EOF_DRAIN_TIMEOUT_MS;
    this.onDrainTimeout = options?.onDrainTimeout;
    this.inner = new StdioServerTransport(
      this.proxyInput,
      stdout,
      options?.maxBufferSize === undefined
        ? undefined
        : { maxBufferSize: options.maxBufferSize },
    );
  }

  private readonly onStdinError = (error: Error): void => {
    this.onerror?.(error);
    void this.close().catch(() => undefined);
  };

  private readonly onStdinEnd = (): void => {
    if (this.stdinEnded || this.closed) return;
    this.stdinEnded = true;
    // Allow any buffered frames piped to proxyInput to dispatch before checking pendingCounts.
    setImmediate(() => {
      if (this.closed) return;
      if (this.pendingCounts.size === 0 && this.activeSends === 0) {
        this.finishDrain();
        return;
      }
      // Keep the timer referenced while draining so a hung unresolved promise
      // cannot let Node exit 0 before the timeout diagnostic runs.
      this.drainTimer = setTimeout(() => {
        if (this.closed) return;
        const remaining = [...this.pendingCounts.values()].reduce(
          (sum, count) => sum + count,
          0,
        );
        if (remaining > 0) this.onDrainTimeout?.(remaining);
        void this.close().catch(() => undefined);
      }, this.drainTimeoutMs);
    });
  };

  private finishDrain(): void {
    if (this.closed) return;
    if (this.drainTimer !== undefined) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
    this.proxyInput.end();
  }

  private trackPending(id: RequestId): void {
    this.pendingCounts.set(id, (this.pendingCounts.get(id) ?? 0) + 1);
  }

  private cancelPending(id: RequestId): void {
    const pending = this.pendingCounts.get(id) ?? 0;
    const sending = this.sendingCounts.get(id) ?? 0;
    if (pending > sending) this.settlePending(id);
  }

  private settlePending(id: RequestId): void {
    const count = this.pendingCounts.get(id);
    if (count === undefined) return;
    if (count <= 1) this.pendingCounts.delete(id);
    else this.pendingCounts.set(id, count - 1);
    if (
      this.stdinEnded &&
      this.pendingCounts.size === 0 &&
      this.activeSends === 0
    )
      this.finishDrain();
  }

  private detachStdin(): void {
    this.stdin.unpipe(this.proxyInput);
    this.stdin.off("error", this.onStdinError);
    this.stdin.off("end", this.onStdinEnd);
    this.stdin.off("close", this.onStdinEnd);
    if (this.stdin.listenerCount("data") === 0) this.stdin.pause();
  }

  async start(): Promise<void> {
    if (this.started) throw new Error("DrainingStdioTransport already started");
    this.started = true;
    this.inner.onmessage = (message: JSONRPCMessage) => {
      if (isJSONRPCRequest(message)) {
        this.trackPending(message.id);
      } else if (
        isJSONRPCNotification(message) &&
        message.method === "notifications/cancelled"
      ) {
        const cancelledId = message.params?.["requestId"];
        if (typeof cancelledId === "string" || typeof cancelledId === "number")
          this.cancelPending(cancelledId);
      }
      this.onmessage?.(message);
    };
    this.inner.onerror = (error) => {
      this.onerror?.(error);
    };
    this.inner.onclose = () => {
      this.closed = true;
      if (this.drainTimer !== undefined) {
        clearTimeout(this.drainTimer);
        this.drainTimer = undefined;
      }
      this.detachStdin();
      this.pendingCounts.clear();
      this.sendingCounts.clear();
      this.activeSends = 0;
      this.onclose?.();
    };
    await this.inner.start();
    this.stdin.pipe(this.proxyInput, { end: false });
    this.stdin.on("error", this.onStdinError);
    this.stdin.on("end", this.onStdinEnd);
    this.stdin.on("close", this.onStdinEnd);
    if (this.stdin.readableEnded || this.stdin.destroyed)
      setImmediate(this.onStdinEnd);
  }

  async send(
    message: JSONRPCMessage,
    _options?: TransportSendOptions,
  ): Promise<void> {
    const responseId =
      (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) &&
      message.id !== undefined
        ? message.id
        : undefined;
    this.activeSends += 1;
    if (responseId !== undefined)
      this.sendingCounts.set(
        responseId,
        (this.sendingCounts.get(responseId) ?? 0) + 1,
      );
    try {
      await this.inner.send(message);
    } finally {
      this.activeSends = Math.max(0, this.activeSends - 1);
      if (responseId !== undefined) {
        const sending = this.sendingCounts.get(responseId);
        if (sending !== undefined) {
          if (sending <= 1) this.sendingCounts.delete(responseId);
          else this.sendingCounts.set(responseId, sending - 1);
        }
        this.settlePending(responseId);
      } else if (
        this.stdinEnded &&
        this.pendingCounts.size === 0 &&
        this.activeSends === 0
      ) {
        this.finishDrain();
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.drainTimer !== undefined) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
    this.detachStdin();
    this.pendingCounts.clear();
    this.sendingCounts.clear();
    this.activeSends = 0;
    this.proxyInput.destroy();
    await this.inner.close();
  }
}

/** Create a stdio server that drains admitted requests on stdin EOF. */
export const createDrainingStdioServe =
  (
    onDrainTimeout: (remaining: number) => void = (remaining) => {
      process.exitCode = 1;
      process.stderr.write(
        `MCP stdio drain timed out with ${remaining} unanswered request(s).\n`,
      );
    },
  ): McpServe =>
  (factory, options) =>
    serveStdio(factory, {
      ...options,
      transport: new DrainingStdioTransport(process.stdin, process.stdout, {
        onDrainTimeout,
      }),
    });

/** Serve MCP over stdio while draining admitted requests on stdin EOF. */
export const serveDrainingStdio: McpServe = createDrainingStdioServe();
