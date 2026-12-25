import { describe, expect, it } from "vitest";

import {
  admitsCanonicalPathSyntax,
  decodeInlineDataUrl,
  hasScheme,
  looksExternal,
  percentDecodeUrlPath,
  stripQueryAndFragment,
} from "./artifactPathSyntax.js";

describe("artifact path syntax", () => {
  it("detects URI schemes without matching bare paths", () => {
    expect(hasScheme("https://example.test/app.js")).toBe(true);
    expect(hasScheme("file:///app.js")).toBe(true);
    expect(hasScheme("node:fs")).toBe(true);
    expect(hasScheme("web3:app.js")).toBe(true);
    expect(hasScheme("h323:user@example.test")).toBe(true);
    expect(hasScheme("x1+custom.v2-test:asset")).toBe(true);
    expect(hasScheme("3web:app.js")).toBe(false);
    expect(hasScheme("./web3:app.js")).toBe(false);
    expect(hasScheme("./relative.js")).toBe(false);
    expect(hasScheme("/absolute.js")).toBe(false);
    expect(hasScheme("app.js")).toBe(false);
  });

  it("flags scheme-qualified and protocol-relative references as external", () => {
    expect(looksExternal("https://example.test/app.js")).toBe(true);
    expect(looksExternal("//example.test/app.js")).toBe(true);
    expect(looksExternal("./app.js")).toBe(false);
    expect(looksExternal("/app.js")).toBe(false);
  });

  it("strips queries and fragments in fragment-first order", () => {
    expect(stripQueryAndFragment("./app.js?token=secret#hash")).toBe(
      "./app.js",
    );
    expect(stripQueryAndFragment("./app.js#hash?token=secret")).toBe(
      "./app.js",
    );
    expect(stripQueryAndFragment("./app.js")).toBe("./app.js");
  });

  it("rejects NUL, backslash, and encoded dot/separator bytes", () => {
    expect(admitsCanonicalPathSyntax("./app.js")).toBe(true);
    expect(admitsCanonicalPathSyntax("dir\\app.js")).toBe(false);
    expect(admitsCanonicalPathSyntax("dir\0app.js")).toBe(false);
    expect(admitsCanonicalPathSyntax("./%2e%2e/secret.js")).toBe(false);
    expect(admitsCanonicalPathSyntax("./%2Fapp.js")).toBe(false);
    expect(admitsCanonicalPathSyntax("./%5capp.js")).toBe(false);
  });
});

it.each([
  ["./plain.js", "./plain.js"],
  ["./a%zz.js", "./a%zz.js"],
  ["./a\0b.js", null],
  ["./a\0%20b.js", null],
  ["./路𐐷/caf%C3%a9%20menu.js", "./路𐐷/café menu.js"],
  ["./a%20literal%zz%25.js", "./a literal%zz%.js"],
  ["./%F0%90%90%B7.js", "./𐐷.js"],
  ["./%C3.js", null],
  ["./%00.js", null],
])("preserves URL path decoding for %j", (input, expected) => {
  expect(percentDecodeUrlPath(input)).toBe(expected);
});

describe("inline data URLs", () => {
  it("decodes percent-encoded and forgiving base64 bodies", () => {
    expect(decodeInlineDataUrl("data:,hello%20world", 100)).toEqual({
      kind: "decoded",
      bytes: Buffer.from("hello world"),
    });
    expect(decodeInlineDataUrl("data:;base64,SGVs bG8=", 100)).toEqual({
      kind: "decoded",
      bytes: Buffer.from("Hello"),
    });
    expect(decodeInlineDataUrl("data:;base64,SGVsbG8", 100)).toEqual({
      kind: "decoded",
      bytes: Buffer.from("Hello"),
    });
    expect(
      decodeInlineDataUrl("data:application/json; base64,SGVsbG8=", 100),
    ).toEqual({ kind: "decoded", bytes: Buffer.from("Hello") });
    expect(
      decodeInlineDataUrl("data:application/json;base64 ,SGVsbG8=", 100),
    ).toEqual({ kind: "decoded", bytes: Buffer.from("Hello") });
  });

  it("refuses oversized bodies and reports malformed ones", () => {
    expect(
      decodeInlineDataUrl(`data:;base64,${"QUJD".repeat(100)}`, 10),
    ).toEqual({
      kind: "too_large",
    });
    expect(decodeInlineDataUrl("data:,123456", 5)).toEqual({
      kind: "too_large",
    });
    expect(decodeInlineDataUrl("data:;base64,%%%", 100)).toEqual({
      kind: "invalid",
    });
    expect(decodeInlineDataUrl("data:no-comma", 100)).toEqual({
      kind: "no_data",
    });
  });
});
