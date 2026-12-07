import { describe, expect, it } from "vitest";

import {
  decodeJavaScriptModuleUrlPath,
  isRelativeJavaScriptModuleSpecifier,
} from "./javascriptModuleSpecifier.js";

describe("isRelativeJavaScriptModuleSpecifier", () => {
  it("recognizes relative directory and path specifiers", () => {
    expect(isRelativeJavaScriptModuleSpecifier(".")).toBe(true);
    expect(isRelativeJavaScriptModuleSpecifier("..")).toBe(true);
    expect(isRelativeJavaScriptModuleSpecifier("./index.js")).toBe(true);
    expect(isRelativeJavaScriptModuleSpecifier("../shared/util.ts")).toBe(true);
  });

  it("rejects dot-prefixed filenames and bare package specifiers", () => {
    expect(isRelativeJavaScriptModuleSpecifier(".env")).toBe(false);
    expect(isRelativeJavaScriptModuleSpecifier("..config")).toBe(false);
    expect(isRelativeJavaScriptModuleSpecifier("@scope/pkg")).toBe(false);
    expect(isRelativeJavaScriptModuleSpecifier("vitest")).toBe(false);
  });
});

describe("decodeJavaScriptModuleUrlPath", () => {
  it("decodes valid percent-encoded module URL paths once", () => {
    expect(
      decodeJavaScriptModuleUrlPath("/app/my%20module/caf%C3%A9.mjs"),
    ).toEqual({
      ok: true,
      value: "/app/my module/café.mjs",
    });
    expect(decodeJavaScriptModuleUrlPath("/app/100%25.js")).toEqual({
      ok: true,
      value: "/app/100%.js",
    });
  });

  it("rejects percent-encoded forward or backslash separators case-insensitively", () => {
    for (const encoded of [
      "/app/a%2fb.js",
      "/app/a%2Fb.js",
      "/app/a%5cb.js",
      "/app/a%5Cb.js",
    ]) {
      expect(decodeJavaScriptModuleUrlPath(encoded)).toEqual({
        ok: false,
        error:
          "ES module URL paths cannot contain percent-encoded slash or backslash bytes.",
      });
    }
  });

  it("rejects decoded NUL bytes", () => {
    expect(decodeJavaScriptModuleUrlPath("/app/file%00.js")).toEqual({
      ok: false,
      error: "The decoded module URL path contains NUL.",
    });
  });

  it("returns an error on malformed percent encoding instead of throwing", () => {
    for (const malformed of ["/app/%zz.js", "/app/%E0%A4%A.js"]) {
      expect(decodeJavaScriptModuleUrlPath(malformed)).toEqual({
        ok: false,
        error: "The module URL path contains malformed percent encoding.",
      });
    }
  });
});
