import { strictUtf8Decoder } from "../domain/strictUtf8.js";
import {
  AnalysisProtocolError,
  AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import {
  fixedAllowanceOptions,
  type FixedAllowance,
} from "../domain/fixedAllowanceRemediation.js";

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
    const options = fixedAllowanceOptions(
      `The ${label} message allowance of ${String(limit)} bytes`,
      "bytes",
      { limit, unit: "bytes" },
    );
    super(
      "mcp_http_response",
      "transport",
      `Upstream ${label} reply exceeded the ${String(limit)}-byte message limit; no partial Evidence was returned.`,
      { max_response_bytes: limit },
      options,
    );
    this.ceiling = { ...options.fixedAllowance, limit };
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
  // SSE lines end in CRLF, LF or CR; a blank line ends an event. The state
  // carries across chunks. A blank line ended by CR resets the count only
  // after its possible LF, so the whole separator belongs to its event.
  let lineLength = 0;
  let afterCr = false;
  let resetPending = false;
  return (bytes) => {
    if (!eventStream) return (current += bytes.byteLength);
    let largest = current;
    for (const byte of bytes) {
      const crlf = afterCr && byte === 0x0a;
      if (resetPending && !crlf) {
        current = 0;
        resetPending = false;
      }
      current += 1;
      if (current > largest) largest = current;
      if (crlf) {
        // The LF of a CRLF pair; the CR already ended the line.
        afterCr = false;
        if (resetPending) {
          current = 0;
          resetPending = false;
        }
        continue;
      }
      afterCr = byte === 0x0d;
      if (byte === 0x0a || byte === 0x0d) {
        if (lineLength === 0) {
          if (afterCr) resetPending = true;
          else current = 0;
        }
        lineLength = 0;
      } else lineLength += 1;
    }
    return largest;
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
