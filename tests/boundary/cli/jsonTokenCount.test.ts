import { constants } from "node:buffer";
import { expect, it } from "vitest";
import {
  jsonOutputParts,
  jsonTextForTokenCount,
} from "../../../src/cli/jsonOutput.js";

it.each(["json", "jsonl"] as const)(
  "serializes a multi-buffer %s token count input once",
  (format) => {
    const value = [{ text: "例😀\n".repeat(24000) }, { id: 2 }];
    const expected =
      format === "json"
        ? JSON.stringify(value)
        : value.map((row) => JSON.stringify(row)).join("\n");
    let calls = 0;
    const result = jsonTextForTokenCount(() => {
      calls += 1;
      return jsonOutputParts(value, format, false);
    });
    expect(result).toEqual({ ok: true, value: expected + "\n" });
    expect(calls).toBe(1);
  },
);

it("preserves every part when the buffered prefix is discarded", () => {
  const chunk = "a".repeat(64 * 1024);
  const parts = [...Array<string>(16).fill(chunk), "尾"];
  expect(jsonTextForTokenCount(() => parts)).toEqual({
    ok: true,
    value: parts.join(""),
  });
});

it("reports the exact oversized length without building a runtime-sized string", () => {
  const chunk = "x".repeat(1024 * 1024);
  const count = Math.floor(constants.MAX_STRING_LENGTH / chunk.length) + 1;
  const parts = [...Array<string>(count).fill(chunk), "end"];
  expect(jsonTextForTokenCount(() => parts)).toEqual({
    ok: false,
    error: count * chunk.length + 3,
  });
});
