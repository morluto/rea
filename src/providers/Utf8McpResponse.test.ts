import { expect, it } from "vitest";
import {
  McpHttpMessageLimitError,
  validateMcpHttpResponse,
  type McpHttpResponseFailure,
} from "./Utf8McpResponse.js";

const LIMIT = 64;

const readThrough = (text: string, split: boolean) => {
  const bytes = new TextEncoder().encode(text);
  const chunks = split
    ? Array.from(bytes, (byte) => Uint8Array.of(byte))
    : [bytes];
  const failures: McpHttpResponseFailure[] = [];
  const response = validateMcpHttpResponse(
    new Response(ReadableStream.from(chunks), {
      headers: { "Content-Type": "text/event-stream" },
    }),
    (failure) => failures.push(failure),
    { label: "test MCP", maxMessageBytes: LIMIT },
  );
  return { body: response.text(), failures };
};

it.each([
  ["CRLF", "\r\n"],
  ["LF", "\n"],
  ["CR", "\r"],
])(
  "counts each SSE event, separator included, after a %s-terminated event",
  async (_, eol) => {
    const first = `event: message${eol}data: ${"p".repeat(30)}${eol}${eol}`;
    const payload = "x".repeat(LIMIT - "data: \n\n".length);
    const text = `${first}data: ${payload}\n\n`;
    for (const split of [false, true]) {
      const exact = readThrough(text, split);
      await expect(exact.body).resolves.toBe(text);
      expect(exact.failures).toEqual([]);
      const over = readThrough(`${first}data: ${payload}x\n\n`, split);
      await expect(over.body).rejects.toBeInstanceOf(McpHttpMessageLimitError);
      expect(over.failures).toEqual([expect.any(McpHttpMessageLimitError)]);
    }
  },
);
