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
      if (this.pendingCounts.size === 0) {
        this.finishDrain();
        return;
      }
      this.drainTimer = setTimeout(() => {
        if (this.closed) return;
        const remaining = [...this.pendingCounts.values()].reduce(
          (sum, count) => sum + count,
          0,
        );
        if (remaining > 0) this.onDrainTimeout?.(remaining);
        void this.close().catch(() => undefined);
      }, this.drainTimeoutMs);
      this.drainTimer.unref();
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

  private settlePending(id: RequestId): void {
    const count = this.pendingCounts.get(id);
    if (count === undefined) return;
    if (count <= 1) this.pendingCounts.delete(id);
    else this.pendingCounts.set(id, count - 1);
    if (this.stdinEnded && this.pendingCounts.size === 0) this.finishDrain();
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
          this.settlePending(cancelledId);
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
    try {
      await this.inner.send(message);
    } finally {
      if (
        (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) &&
        message.id !== undefined
      )
        this.settlePending(message.id);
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
    this.proxyInput.destroy();
    await this.inner.close();
  }
}

/** Serve MCP over stdio while draining admitted requests on stdin EOF. */
export const serveDrainingStdio: McpServe = (factory, options) =>
  serveStdio(factory, {
    ...options,
    transport: new DrainingStdioTransport(process.stdin, process.stdout, {
      onDrainTimeout: (remaining) => {
        process.exitCode = 1;
        process.stderr.write(
          `MCP stdio drain timed out with ${remaining} unanswered request(s).\n`,
        );
      },
    }),
  });
