import { explicitValueSpans } from "../domain/explicitSensitiveValues.js";
import {
  DIAGNOSTIC_SOURCE_BYTES,
  diagnosticMarker,
  jsonDiagnosticSpans,
  redactedDiagnosticParts,
} from "../providers/TransportDiagnostic.js";
import { transportCredentialValues } from "../providers/TransportCredentialValues.js";
import { ellipsisExcerpt } from "../domain/excerpt.js";
import {
  cancelledBy,
  isAborted,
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

export interface BinaryNinjaToolReply {
  readonly text: string | null;
  readonly structured: Readonly<Record<string, JsonValue>> | null;
}

export interface BinaryNinjaMcpConnection {
  readonly connected: boolean;
  connect(signal?: AbortSignal): Promise<readonly string[]>;
  call(
    name: string,
    args: Readonly<Record<string, JsonValue>>,
    signal?: AbortSignal,
  ): Promise<BinaryNinjaToolReply>;
  serverInfo(): JsonValue;
  close(): Promise<void>;
}

export class BinaryNinjaToolError extends AnalysisProtocolError {
  readonly functionNotFound: boolean;

  constructor(
    name: string,
    errorCode: string,
    message: string,
    redact: (text: string) => string = (text) => text,
  ) {
    const tool = redact(name);
    const code = redact(errorCode);
    const reason = redact(message);
    super(`Binary Ninja ${tool} failed with ${code}: ${reason}`, {
      diagnostics: { tool, error_code: code, reason },
    });
    this.functionNotFound = errorCode === "function_not_found";
  }
}

const MAX_DIAGNOSTIC_CHARACTERS = 4096;

export const createBinaryNinjaRedactor = (
  headers: Headers,
): ((text: string) => string) => {
  const values = transportCredentialValues(headers.entries());
  const replacement = diagnosticMarker(values, "[redacted]");
  const matches = (value: string) => explicitValueSpans(value, values);
  return (text) => {
    if (values.length === 0)
      return ellipsisExcerpt(text, MAX_DIAGNOSTIC_CHARACTERS);
    const source =
      Buffer.byteLength(text, "utf8") > DIAGNOSTIC_SOURCE_BYTES
        ? `[Binary Ninja diagnostic omitted: exceeds ${DIAGNOSTIC_SOURCE_BYTES} UTF-8 bytes]`
        : text;
    const spans = jsonDiagnosticSpans(
      source,
      matches,
      "unclassified",
      () =>
        new AnalysisProtocolError(
          "Binary Ninja diagnostic is too large to decode.",
        ),
    );
    return ellipsisExcerpt(
      [...redactedDiagnosticParts(source, spans, replacement)].join(""),
      MAX_DIAGNOSTIC_CHARACTERS,
    );
  };
};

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
          tool,
          parsed.data.errorCode,
          parsed.data.errorMessage,
          redact,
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

export const createBinaryNinjaMcpConnection = (
  config: BinaryNinjaConfiguration,
): BinaryNinjaMcpConnection => {
  let client: StructuredContentMcpClient | undefined;
  let initialized = false;
  const headers = new Headers(mcpRequestHeaderEntries(config.headers));
  const redact = createBinaryNinjaRedactor(headers);
  let httpResponseFailure: McpHttpResponseFailure | undefined;
  const activeClient = () =>
    initialized &&
    httpResponseFailure === undefined &&
    client?.transport !== undefined
      ? client
      : undefined;
  const throwIfCancelled = (
    operation: string,
    signal: AbortSignal | undefined,
  ): void => {
    if (isAborted(signal)) throw cancelledBy(operation, signal);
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
    initialized = false;
    httpResponseFailure = undefined;
  };
  const initialize = async (signal?: AbortSignal) => {
    await close();
    const next = new StructuredContentMcpClient({
      name: "rea-binary-ninja-provider",
      version: "1",
    });
    client = next;
    const deadline = new ProviderStartupDeadline(config.timeoutMs, signal);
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
      initialized = true;
      return next;
    } finally {
      startupSignal = undefined;
      deadline.dispose();
    }
  };
  return {
    get connected() {
      return activeClient() !== undefined;
    },
    async connect(signal) {
      throwIfCancelled("binary_ninja_mcp_connect", signal);
      const session = activeClient() ?? (await initialize(signal));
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
      const session = activeClient();
      if (session === undefined)
        throw new AnalysisProtocolError("Binary Ninja MCP is not connected.");
      const result = await session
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
