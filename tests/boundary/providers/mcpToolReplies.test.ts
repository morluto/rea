import { describe, expect, it } from "vitest";

import { decodeIdaToolResult } from "../../../src/ida/IdaMcpConnection.js";
import { decodeJebToolResult } from "../../../src/jeb/JebMcpConnection.js";

const image = { type: "image", data: "AA==", mimeType: "image/png" };
const text = (value: string) => ({ type: "text", text: value });

describe.each([
  ["IDA", (reply: unknown) => decodeIdaToolResult(reply)],
  ["JEB", (reply: unknown) => decodeJebToolResult(reply)],
] as const)("%s MCP tool replies", (_provider, decode) => {
  it.each(["1e400", '{"observed":1e400}'])(
    "rejects JSON text outside the JSON value contract: %s",
    (value) => {
      expect(() => decode({ content: [text(value)] })).toThrow(
        "JSON numbers must be finite",
      );
    },
  );

  it("selects structured evidence ahead of text while admitting mixed content", () => {
    expect(
      decode({
        content: [image, text("fallback")],
        structuredContent: { observed: true },
      }),
    ).toEqual({ observed: true });
    expect(decode({ content: [image, text('{"fallback":true}')] })).toEqual({
      fallback: true,
    });
  });

  it.each([
    [null, ["structuredContent"]],
    [[], ["structuredContent"]],
    ["invalid", ["structuredContent"]],
    [{ observed: Infinity }, []],
  ])(
    "refuses invalid structured evidence beside usable text (%#)",
    (structuredContent, path) => {
      expect(() =>
        decode({ content: [text("fallback")], structuredContent }),
      ).toThrow(
        expect.objectContaining({
          issues: [expect.objectContaining({ path, code: "custom" })],
        }),
      );
    },
  );

  it.each([[[image]], [[text("first"), text("second")]]])(
    "does not read content without one text block as an observation (%#)",
    (content) => {
      expect(() => decode({ content })).toThrow("empty observation");
    },
  );
});
