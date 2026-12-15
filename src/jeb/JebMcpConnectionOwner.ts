import { StructuredContentMcpClient } from "../providers/StructuredContentMcpClient.js";
import {
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { AnalysisCleanupLease } from "../resources/index.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { withDelegatedCleanupOwner } from "../domain/analysisErrorCleanup.js";
import { SharedStartupAttempt } from "../process/SharedStartupAttempt.js";
import type { Result } from "../domain/result.js";
import {
  MCP_HTTP_MAX_MESSAGE_BYTES,
  type McpHttpResponseFailure,
  validateMcpHttpResponse,
} from "../providers/Utf8McpResponse.js";
import { errorMessage } from "../kernel/errorMessage.js";

/** Physical SDK failure captured before any subsequent resource cleanup. */
export class JebMcpPhysicalFailure extends Error {
  constructor(
    readonly phase: "catalog" | "tool",
    override readonly cause: unknown,
  ) {
    super(`JEB MCP ${phase} failed`, { cause });
    this.name = "JebMcpPhysicalFailure";
  }
}

/** An operation failed while its exact connection still has pending cleanup. */
export class JebMcpCleanupFailure extends ProviderCleanupError {
  constructor(
    readonly primaryFailure: unknown,
    readonly cleanupFailure: ProviderCleanupError,
    operation: string,
  ) {
    super(
      "jeb",
      cleanupFailure.cleanupResources,
      {
        reason: "JEB MCP operation and cleanup failed",
      },
      {
        operation,
        cause: new AggregateError(
          [primaryFailure, cleanupFailure],
          "JEB MCP operation and cleanup failed",
          { cause: primaryFailure },
        ),
      },
    );
    withDelegatedCleanupOwner(this, cleanupFailure);
  }
}

/** One SDK client owns its attached transport; failed cleanup retains both identities. */
export class JebMcpConnectionOwner {
  readonly client = new StructuredContentMcpClient({
    name: "rea-jeb",
    version: "0.0.0",
  });
  readonly transport: StreamableHTTPClientTransport;
  readonly signal = new AbortController();
  tools: readonly string[] | undefined;
  acquisition:
    | SharedStartupAttempt<Result<readonly string[], unknown>>
    | undefined;
  acquisitionFailure: { readonly cause: unknown } | undefined;
  invalidation:
    | { readonly failure: Promise<unknown>; settled: boolean }
    | undefined;
  readonly #clientResource: string;
  readonly #transportResource: string;
  readonly #lease: AnalysisCleanupLease;
  #clientClosed = false;
  #transportClosed = false;
  #disposal: Promise<void> | undefined;
  #httpResponseFailure: McpHttpResponseFailure | undefined;

  constructor(endpoint: URL) {
    this.transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { redirect: "error" },
      fetch: async (input, init) =>
        validateMcpHttpResponse(
          await fetch(input, init),
          (failure) => {
            this.#httpResponseFailure ??= failure;
            this.tools = undefined;
            void this.transport.close().catch(() => undefined);
          },
          { label: "JEB MCP", maxMessageBytes: MCP_HTTP_MAX_MESSAGE_BYTES },
        ),
    });
    this.#clientResource = `${endpoint} (JEB MCP client)`;
    this.#transportResource = `${endpoint} (JEB MCP transport)`;
    this.#lease = new AnalysisCleanupLease(
      () => this.#dispose(),
      [this.#clientResource, this.#transportResource],
    );
  }

  get disposing(): boolean {
    return this.#disposal !== undefined;
  }

  /** Attribute only the actual transport close caused by a refused response body. */
  responseFailure(cause: unknown): unknown {
    return this.#httpResponseFailure !== undefined &&
      cause instanceof SdkError &&
      cause.code === SdkErrorCode.ConnectionClosed
      ? this.#httpResponseFailure
      : cause;
  }

  get cleanupResources(): readonly string[] {
    return [
      ...(this.#clientClosed ? [] : [this.#clientResource]),
      ...(this.#transportClosed ? [] : [this.#transportResource]),
    ];
  }

  close(): Promise<void> {
    return this.#lease.release();
  }

  async #dispose(): Promise<void> {
    if (this.#disposal !== undefined) return this.#disposal;
    const disposal = this.#closeResources();
    this.#disposal = disposal;
    try {
      await disposal;
    } catch (cause: unknown) {
      this.#disposal = undefined;
      throw cause;
    }
  }

  async #closeResources(): Promise<void> {
    const failures: unknown[] = [];
    if (!this.#clientClosed) {
      const attached = this.client.transport === this.transport;
      try {
        await this.client.close();
        this.#clientClosed = true;
        // SDK 2.3.1 awaits its attached transport's close before resolving.
        if (attached) this.#transportClosed = true;
      } catch (cause: unknown) {
        failures.push(cause);
      }
    }
    if (!this.#transportClosed) {
      try {
        await this.transport.close();
        this.#transportClosed = true;
      } catch (cause: unknown) {
        failures.push(cause);
      }
    }
    if (failures.length === 0) return;
    const failure = new ProviderCleanupError(
      "jeb",
      this.cleanupResources,
      {
        reason: failures.map((cause) => errorMessage(cause)).join("; "),
      },
      {
        operation: "close_jeb_connection",
        cause: new AggregateError(
          failures,
          "JEB MCP connection cleanup failed",
        ),
      },
    ).bindCleanupResourceOwner(this);
    this.#lease.bindCleanupError(failure);
    throw failure;
  }
}
