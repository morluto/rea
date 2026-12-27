import { describe, expect, it } from "vitest";

import {
  escapeJsonPointerToken,
  jsonPointerSyntaxProblem,
  jsonPointerTokens,
  unescapeJsonPointerToken,
} from "./jsonPointer.js";

describe("jsonPointer", () => {
  it("escapes and unescapes the RFC 6901 special characters", () => {
    expect(escapeJsonPointerToken("a/b~c")).toBe("a~1b~0c");
    expect(unescapeJsonPointerToken("a~1b~0c")).toBe("a/b~c");
    expect(unescapeJsonPointerToken("~01")).toBe("~1");
    expect(escapeJsonPointerToken("plain")).toBe("plain");
    expect(unescapeJsonPointerToken("plain")).toBe("plain");
    expect(escapeJsonPointerToken("")).toBe("");
    expect(unescapeJsonPointerToken("")).toBe("");
  });

  it("returns the same string for tokens without escape characters", () => {
    for (const token of ["name=row", "[@id=r1]", "page~2", "curl~", "a~b"]) {
      expect(escapeJsonPointerToken(token)).toBe(
        token.replaceAll("~", "~0").replaceAll("/", "~1"),
      );
      expect(unescapeJsonPointerToken(token)).toBe(
        token.replaceAll("~1", "/").replaceAll("~0", "~"),
      );
    }
  });

  it("splits a pointer into unescaped tokens", () => {
    expect(jsonPointerTokens("")).toEqual([]);
    expect(jsonPointerTokens("/a~1b/c~0d")).toEqual(["a/b", "c~d"]);
    expect(jsonPointerSyntaxProblem("a/b")).toBe("missing-slash");
    expect(jsonPointerSyntaxProblem("/a~2")).toBe("invalid-escape");
    expect(jsonPointerSyntaxProblem("/a~1")).toBeNull();
  });
});
