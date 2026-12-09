import { expect, it } from "vitest";
import {
  McpHttpMessageLimitError,
  validateMcpHttpResponse,
  type McpHttpResponseFailure,
} from "./Utf8McpResponse.js";

const LIMIT = 64;

/** Read an SSE body through the validator, one chunk per byte when split. */
const readThrough = async (
  text: string,
  split: boolean,
): Promise<McpHttpResponseFailure | undefined> => {
  const bytes = new TextEncoder().encode(text);
  const chunks = split
    ? Array.from(bytes, (byte) => Uint8Array.of(byte))
    : [bytes];
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  let rejected: McpHttpResponseFailure | undefined;
  const response = validateMcpHttpResponse(
    new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
    (failure) => {
      rejected = failure;
    },
    { label: "test MCP", maxMessageBytes: LIMIT },
  );
  await response.text().catch(() => undefined);
  return rejected;
};

/** One LF-terminated event of exactly `bytes` bytes, separator included. */
const eventOf = (bytes: number): string => {
  const frame = "data: \n\n";
  return `data: ${"x".repeat(bytes - frame.length)}\n\n`;
};

it.each([
  ["CRLF", "\r\n"],
  ["LF", "\n"],
  ["CR", "\r"],
])(
  "counts each SSE event, separator included, after a %s-terminated event",
  async (_, eol) => {
    const first = `event: message${eol}data: ${"p".repeat(30)}${eol}${eol}`;
    for (const split of [false, true]) {
      expect(await readThrough(first + eventOf(LIMIT), split)).toBeUndefined();
      expect(
        await readThrough(first + eventOf(LIMIT + 1), split),
      ).toBeInstanceOf(McpHttpMessageLimitError);
    }
  },
);
