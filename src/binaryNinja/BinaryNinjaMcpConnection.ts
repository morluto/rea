import { ellipsisExcerpt } from "../domain/excerpt.js";
import {
  cancelledBy,
  carriedReason,
  AnalysisProtocolError,
  AnalysisTimeoutError,
} from "../domain/analysisErrorCore.js";
import {
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { ProviderStartupDeadline } from "../process/ProviderDeadline.js";
import { mcpRequestHeaderEntries } from "../providers/McpRequestHeaders.js";
import { mcpToolResultSchema } from "../providers/McpToolResult.js";
import { StructuredContentMcpClient } from "../providers/StructuredContentMcpClient.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import {
  jsonObjectSchema,
  jsonValueSchema,
  type JsonValue,
} from "../domain/jsonValue.js";
import type { BinaryNinjaConfiguration } from "./BinaryNinjaConfiguration.js";
import { binaryNinjaToolErrorSchema } from "./BinaryNinjaProtocolValues.js";
import {
  MCP_HTTP_MAX_MESSAGE_BYTES,
  McpHttpMessageLimitError,
  McpHttpUtf8Error,
  validateMcpHttpResponse,
  type McpHttpResponseFailure,
} from "../providers/Utf8McpResponse.js";

/** One decoded tool reply: rendered text, structured content, or both. */
export interface BinaryNinjaToolReply {
  readonly text: string | null;
  readonly structured: Readonly<Record<string, JsonValue>> | null;
}

/** Injectable MCP boundary used by the provider and its conformance tests. */
export interface BinaryNinjaMcpConnection {
  /** Initialize and return every advertised tool name. */
  connect(signal?: AbortSignal): Promise<readonly string[]>;
  call(
    name: string,
    args: Readonly<Record<string, JsonValue>>,
    signal?: AbortSignal,
  ): Promise<BinaryNinjaToolReply>;
  serverInfo(): JsonValue;
  close(): Promise<void>;
}

/** A tool error the server reported with its own machine-readable code. */
export class BinaryNinjaToolError extends AnalysisProtocolError {
  constructor(
    readonly tool: string,
    readonly code: string,
    readonly reason: string,
  ) {
    super(`Binary Ninja ${tool} failed with ${code}: ${reason}`, {
      diagnostics: { tool, error_code: code, reason },
    });
  }
}

const MAX_DIAGNOSTIC_CHARACTERS = 4096;

/** Redact authentication values as Fetch sends them, preserving non-secret headers. */
export const createBinaryNinjaRedactor = (
  headers: Headers,
): ((text: string) => string) => {
  const secrets = [...headers.entries()]
    .filter(([name]) =>
      ["authorization", "proxy-authorization", "cookie"].includes(name),
    )
    .map(([, value]) => value)
    .flatMap((value) => {
      const bearer = /^Bearer\s+(.+)$/iu.exec(value)?.[1];
      return bearer === undefined ? [value] : [value, bearer];
    })
    .filter((value) => value.length > 0)
    .sort((left, right) => right.length - left.length);
  return (text) => {
    let redacted = text;
    for (const secret of secrets)
      redacted = redacted.replaceAll(secret, "[redacted]");
    return ellipsisExcerpt(redacted, MAX_DIAGNOSTIC_CHARACTERS);
  };
};

/** Decode one reply. An error result keeps its producer code; content must be text. */
export const decodeBinaryNinjaToolResult = (
  tool: string,
  input: unknown,
  redact: (text: string) => string = (text) => text,
): BinaryNinjaToolReply => {
  const result = mcpToolResultSchema.parse(input);
  if (result.content.some((block) => block.type !== "text"))
    throw new AnalysisProtocolError(
      `Binary Ninja ${tool} returned non-text content.`,
    );
  const text =
    result.content.length === 0
      ? null
      : result.content.map((block) => block.text ?? "").join("\n");
  const structured =
    result.structuredContent === undefined
      ? null
      : jsonObjectSchema.parse(result.structuredContent);
  if (result.isError === true) {
    let error: unknown = structured;
    if (error === null && text !== null)
      try {
        error = JSON.parse(text);
      } catch {
        error = null;
      }
    const parsed = binaryNinjaToolErrorSchema.safeParse(error);
    throw parsed.success
      ? new BinaryNinjaToolError(
          redact(tool),
          redact(parsed.data.errorCode),
          redact(parsed.data.errorMessage),
        )
      : new AnalysisProtocolError(
          `Binary Ninja ${tool} failed without a machine-readable error code.`,
        );
  }
  if (text === null && structured === null)
    throw new AnalysisProtocolError(
      `Binary Ninja ${tool} returned neither text nor structured content.`,
    );
  return { text, structured };
};

/** Create a Streamable HTTP connection to Binary Ninja's GUI MCP server. */
export const createBinaryNinjaMcpConnection = (
  config: BinaryNinjaConfiguration,
): BinaryNinjaMcpConnection => {
  let client: StructuredContentMcpClient | undefined;
  let connected = false;
  const headers = new Headers(mcpRequestHeaderEntries(config.headers));
  const redact = createBinaryNinjaRedactor(headers);
  let httpResponseFailure: McpHttpResponseFailure | undefined;
  const throwIfCancelled = (
    operation: string,
    signal: AbortSignal | undefined,
  ): void => {
    if (signal?.aborted === true)
      throw cancelledBy(operation, carriedReason(signal.reason));
  };
  const timeout = (operation: string, cause?: Error) =>
    new AnalysisTimeoutError(operation, config.timeoutMs, {
      ...(cause === undefined ? {} : { cause }),
      remediationAction:
        "Raise timeoutMs in REA_BINARY_NINJA_MCP_CONFIG or wait for Binary Ninja analysis to finish.",
    });
  const failure = (
    cause: unknown,
    operation: string,
    signal: AbortSignal | undefined,
  ): never => {
    throwIfCancelled(operation, signal);
    if (
      cause instanceof McpHttpUtf8Error ||
      cause instanceof McpHttpMessageLimitError
    )
      throw cause;
    if (
      httpResponseFailure !== undefined &&
      cause instanceof SdkError &&
      cause.code === SdkErrorCode.ConnectionClosed
    )
      throw httpResponseFailure;
    const reason = redact(
      cause instanceof Error
        ? cause.message
        : "Unknown Binary Ninja MCP failure",
    );
    const retained = new Error(reason);
    if (cause instanceof SdkError && cause.code === SdkErrorCode.RequestTimeout)
      throw timeout(operation, retained);
    throw new ProviderAdapterError("binary-ninja", "transport", {
      cause: retained,
      diagnostics: {
        reason,
        recovery:
          "Start the Binary Ninja GUI MCP server (Plugins > MCP > Start Server) and check REA_BINARY_NINJA_MCP_CONFIG; see docs/providers/binary-ninja.md.",
      },
    });
  };
  const options = (signal: AbortSignal | undefined) => ({
    timeout: config.timeoutMs,
    ...(signal === undefined ? {} : { signal }),
  });
  const close = async () => {
    if (client === undefined) return;
    await client
      .close()
      .catch((cause: unknown) =>
        failure(cause, "binary_ninja_mcp_close", undefined),
      );
    client = undefined;
    connected = false;
    httpResponseFailure = undefined;
  };
  const initialize = async (signal?: AbortSignal) => {
    // A transport is single-use. Join failed startup cleanup before replacing it.
    await close();
    const next = new StructuredContentMcpClient({
      name: "rea-binary-ninja-provider",
      version: "1",
    });
    client = next;
    const deadline = new ProviderStartupDeadline(config.timeoutMs, signal);
    // The SDK does not forward request options to notifications/initialized.
    let startupSignal: AbortSignal | undefined = deadline.signal;
    try {
      const transport = new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: { headers, redirect: "error" },
        fetch: async (input, init) =>
          validateMcpHttpResponse(
            await fetch(
              input,
              startupSignal === undefined
                ? init
                : {
                    ...init,
                    signal:
                      init?.signal == null
                        ? startupSignal
                        : AbortSignal.any([init.signal, startupSignal]),
                  },
            ),
            (failure) => {
              httpResponseFailure ??= failure;
              // Closing the actual transport also settles other pending SSE calls.
              void transport.close().catch(() => undefined);
            },
            {
              label: "Binary Ninja MCP",
              maxMessageBytes: MCP_HTTP_MAX_MESSAGE_BYTES,
            },
          ),
      });

      const operation = "binary_ninja_mcp_connect";
      await next
        .connect(transport, options(deadline.signal))
        .catch((cause: unknown) => {
          if (deadline.interruption === "timeout") throw timeout(operation);
          failure(cause, operation, signal);
        });
      if (deadline.interruption === "timeout") throw timeout(operation);
      throwIfCancelled(operation, signal);
      connected = true;
      return next;
    } finally {
      startupSignal = undefined;
      deadline.dispose();
    }
  };
  return {
    async connect(signal) {
      throwIfCancelled("binary_ninja_mcp_connect", signal);
      // Target discovery can retry on an already initialized session.
      const session =
        connected && client !== undefined ? client : await initialize(signal);
      const names: string[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await session
          .listTools(
            cursor === undefined ? undefined : { cursor },
            options(signal),
          )
          .catch((cause: unknown) =>
            failure(cause, "binary_ninja_mcp_catalog", signal),
          );
        names.push(...page.tools.map(({ name }) => name));
        cursor = page.nextCursor;
        if (cursor !== undefined) {
          if (cursors.has(cursor))
            throw new AnalysisProtocolError(
              "Binary Ninja MCP repeated a tools/list cursor.",
            );
          cursors.add(cursor);
        }
      } while (cursor !== undefined);
      return names;
    },
    async call(name, args, signal) {
      throwIfCancelled(name, signal);
      if (!connected || client === undefined)
        throw new AnalysisProtocolError("Binary Ninja MCP is not connected.");
      const result = await client
        .callTool({ name, arguments: { ...args } }, options(signal))
        .catch((cause: unknown) => failure(cause, name, signal));
      try {
        return decodeBinaryNinjaToolResult(name, result, redact);
      } catch (cause: unknown) {
        if (cause instanceof BinaryNinjaToolError) throw cause;
        return failure(cause, name, signal);
      }
    },
    serverInfo: () => jsonValueSchema.parse(client?.getServerVersion() ?? null),
    close,
  };
};
