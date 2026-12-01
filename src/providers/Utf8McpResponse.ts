import { strictUtf8Decoder } from "../domain/strictUtf8.js";
import {
  AnalysisProtocolError,
  AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import type { FixedAllowance } from "../domain/fixedAllowanceRemediation.js";

/** Authored byte-validation failure, distinct from arbitrary upstream protocol diagnostics. */
export class McpHttpUtf8Error extends AnalysisProtocolError {
  constructor(cause: unknown) {
    super("MCP HTTP response body omitted: not valid UTF-8.", { cause });
  }
}

/**
 * One MCP message in an HTTP reply exceeded the consumer's fixed per-message
 * allowance. Adapters with their own operation attribution read `ceiling`.
 */
export class McpHttpMessageLimitError extends AnalysisResourceConstraintError {
  readonly ceiling: FixedAllowance & { readonly limit: number };

  constructor(label: string, limit: number) {
    const ceiling = {
      name: `The ${label} message allowance of ${String(limit)} bytes`,
      kind: "bytes" as const,
      limit,
      unit: "bytes",
    };
    super(
      "mcp_http_response",
      "transport",
      `Upstream ${label} reply exceeded the ${String(limit)}-byte message limit; no partial Evidence was returned.`,
      { max_response_bytes: limit },
      { retryable: false, fixedAllowance: ceiling },
    );
    this.ceiling = ceiling;
  }
}

export type McpHttpResponseFailure =
  | McpHttpUtf8Error
  | McpHttpMessageLimitError;

/** Default per-message allowance for MCP HTTP replies, equal to the stdio frame default. */
export const MCP_HTTP_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/** Bytes of the current message: the whole body, or the current SSE event. */
const messageByteCounter = (
  eventStream: boolean,
): ((bytes: Uint8Array) => number) => {
  let current = 0;
  // Whether the bytes since the last LF, ignoring CR, are empty: a blank line
  // ends an SSE event.
  let lineEmpty = true;
  return (bytes) => {
    if (!eventStream) return (current += bytes.byteLength);
    let largest = current;
    let start = 0;
    for (;;) {
      const newline = bytes.indexOf(0x0a, start);
      const end = newline === -1 ? bytes.byteLength : newline;
      if (lineEmpty)
        for (let index = start; index < end; index += 1)
          if (bytes[index] !== 0x0d) {
            lineEmpty = false;
            break;
          }
      current += end - start + (newline === -1 ? 0 : 1);
      largest = Math.max(largest, current);
      if (newline === -1) return largest;
      if (lineEmpty) current = 0;
      lineEmpty = true;
      start = newline + 1;
    }
  };
};

/**
 * Validate accepted MCP message bytes before Fetch or the SDK can replace
 * malformed UTF-8, and refuse a message larger than `maxMessageBytes` before
 * the SDK buffers or parses it. A JSON body is one message; an SSE stream is
 * bounded per event.
 */
export const validateMcpHttpResponse = (
  response: Response,
  rejectTransport: (failure: McpHttpResponseFailure) => void,
  limit: { readonly label: string; readonly maxMessageBytes: number },
): Response => {
  // Failed HTTP responses belong to each adapter's existing diagnostic policy.
  if (!response.ok || response.body === null) return response;
  const decoder = strictUtf8Decoder("preserve");
  const mediaType = response.headers.get("content-type") ?? "";
  const count = messageByteCounter(
    /^\s*text\/event-stream\s*(?:;|$)/iu.test(mediaType),
  );
  const reject = (failure: McpHttpResponseFailure): never => {
    // SDK 2.3.1 reports SSE read errors without settling pending tools/call.
    // The lifetime owner closes the actual transport to reject that work.
    rejectTransport(failure);
    throw failure;
  };
  const validate = (bytes?: Uint8Array): void => {
    try {
      decoder.decode(bytes, { stream: bytes !== undefined });
    } catch (cause: unknown) {
      reject(new McpHttpUtf8Error(cause));
    }
  };
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        if (count(bytes) > limit.maxMessageBytes)
          reject(
            new McpHttpMessageLimitError(limit.label, limit.maxMessageBytes),
          );
        validate(bytes);
        controller.enqueue(bytes);
      },
      flush() {
        validate();
      },
    }),
  );
  const validated = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  Object.defineProperties(validated, {
    url: { value: response.url },
    redirected: { value: response.redirected },
    type: { value: response.type },
  });
  return validated;
};
