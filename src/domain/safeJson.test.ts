import { expect, it } from "vitest";
import { safeParseBase64UrlJson, safeParseUtf8Json } from "./safeJson.js";

it("distinguishes malformed UTF-8 from a literal Unicode replacement character", () => {
  const invalid = Buffer.concat([
    Buffer.from('{"message":"'),
    Buffer.from([0xff]),
    Buffer.from('"}'),
  ]);
  expect(safeParseBase64UrlJson(invalid.toString("base64url"))).toMatchObject({
    ok: false,
    cause: { code: "ERR_ENCODING_INVALID_ENCODED_DATA" },
  });
  expect(safeParseUtf8Json(invalid)).toMatchObject({
    ok: false,
    cause: { code: "ERR_ENCODING_INVALID_ENCODED_DATA" },
  });
  expect(safeParseUtf8Json(Buffer.from('{"message":"valid � 雪"}'))).toEqual({
    ok: true,
    value: { message: "valid � 雪" },
  });
});

it.each(["\uFEFF{}", '{"message":', ""])(
  "retains strict JSON failure causes for %j",
  (text) => {
    expect(safeParseUtf8Json(Buffer.from(text))).toMatchObject({
      ok: false,
      cause: expect.any(SyntaxError),
    });
  },
);

it("accepts only the canonical base64url spelling of JSON bytes", () => {
  for (const value of [0, {}, true, "雪�", ["file", 9]]) {
    const bytes = Buffer.from(JSON.stringify(value));
    const encoded = bytes.toString("base64url");
    expect(safeParseBase64UrlJson(encoded)).toEqual({ ok: true, value });
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    for (const last of alphabet) {
      const alternative = encoded.slice(0, -1) + last;
      if (
        alternative === encoded ||
        !Buffer.from(alternative, "base64url").equals(bytes)
      )
        continue;
      expect(safeParseBase64UrlJson(alternative)).toMatchObject({ ok: false });
    }
  }
});
