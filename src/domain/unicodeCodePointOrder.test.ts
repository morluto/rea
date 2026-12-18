import { describe, expect, it } from "vitest";

import {
  compareUnicodeCodePoints,
  compositeKey,
} from "./unicodeCodePointOrder.js";

describe("compareUnicodeCodePoints", () => {
  it("returns zero for identical and empty strings", () => {
    expect(compareUnicodeCodePoints("", "")).toBe(0);
    expect(compareUnicodeCodePoints("abc", "abc")).toBe(0);
    expect(compareUnicodeCodePoints("🚀", "🚀")).toBe(0);
  });

  it("orders ASCII strings and respects case sensitivity", () => {
    expect(compareUnicodeCodePoints("a", "b")).toBeLessThan(0);
    expect(compareUnicodeCodePoints("b", "a")).toBeGreaterThan(0);
    expect(compareUnicodeCodePoints("apple", "banana")).toBeLessThan(0);
    expect(compareUnicodeCodePoints("banana", "apple")).toBeGreaterThan(0);
    expect(compareUnicodeCodePoints("A", "a")).toBeLessThan(0);
    expect(compareUnicodeCodePoints("a", "A")).toBeGreaterThan(0);
  });

  it("handles prefix ordering in both directions", () => {
    expect(compareUnicodeCodePoints("a", "ab")).toBe(-1);
    expect(compareUnicodeCodePoints("ab", "a")).toBe(1);
    expect(compareUnicodeCodePoints("", "nonempty")).toBe(-1);
    expect(compareUnicodeCodePoints("nonempty", "")).toBe(1);
  });

  it("preserves Unicode code-point order over UTF-16 surrogate inversion", () => {
    expect(compareUnicodeCodePoints("\uE000", "\u{10000}")).toBeLessThan(0);
    expect(compareUnicodeCodePoints("\u{10000}", "\uE000")).toBeGreaterThan(0);
  });

  it("orders strings with supplementary-plane characters", () => {
    expect(compareUnicodeCodePoints("✨", "🚀")).toBeLessThan(0);
    expect(compareUnicodeCodePoints("🚀", "✨")).toBeGreaterThan(0);
    expect(compareUnicodeCodePoints("🚀", "🛸")).toBeLessThan(0);
    expect(compareUnicodeCodePoints("🛸", "🚀")).toBeGreaterThan(0);
  });

  it("advances code-unit indices correctly when astral characters precede other characters", () => {
    expect(compareUnicodeCodePoints("🚀a", "🚀b")).toBeLessThan(0);
    expect(compareUnicodeCodePoints("🚀b", "🚀a")).toBeGreaterThan(0);
    expect(compareUnicodeCodePoints("🚀", "🚀a")).toBe(-1);
    expect(compareUnicodeCodePoints("🚀a", "🚀")).toBe(1);
  });

  it("sorts arrays deterministically across ASCII, BMP, and supplementary characters", () => {
    const unsorted = ["b", "a", "🚀", "\uE000", "ab", "✨", "A", "🚀a"];
    const sorted = [...unsorted].sort(compareUnicodeCodePoints);
    expect(sorted).toEqual(["A", "a", "ab", "b", "✨", "\uE000", "🚀", "🚀a"]);
  });

  it("keeps UTF-16 order equivalent to code-point order for BMP-only pairs", () => {
    const pairs: readonly (readonly [string, string])[] = [
      ["\u0000", "\u007f"],
      ["\u007f", "\u0080"],
      ["\uD7FF", "\uE000"],
      ["\uE000", "\uFFFF"],
      ["\uF8FF", "\u0000"],
    ];
    for (const [first, second] of pairs) {
      expect(Math.sign(compareUnicodeCodePoints(first, second))).toBe(
        first < second ? -1 : first > second ? 1 : 0,
      );
      expect(Math.sign(compareUnicodeCodePoints(second, first))).toBe(
        second < first ? -1 : second > first ? 1 : 0,
      );
    }
  });

  it("orders a lone surrogate against BMP and supplementary code points", () => {
    expect(compareUnicodeCodePoints("\ud800", "\ue000")).toBeLessThan(0);
    expect(compareUnicodeCodePoints("\udfff", "\ue000")).toBeLessThan(0);
    expect(compareUnicodeCodePoints("\ue000", "\ud800")).toBeGreaterThan(0);
    expect(compareUnicodeCodePoints("\ud800", "\u{10000}")).toBeLessThan(0);
    expect(compareUnicodeCodePoints("\u{10000}", "\ud800")).toBeGreaterThan(0);
  });
});

describe("compositeKey", () => {
  it("serializes an empty tuple", () => {
    expect(compositeKey([])).toBe("[]");
  });

  it("serializes heterogeneous primitive values", () => {
    expect(compositeKey(["scope", 42, true, null])).toBe(
      '["scope",42,true,null]',
    );
  });

  it("prevents collisions when values contain embedded NUL characters", () => {
    const keyA = compositeKey(["a\u0000b", "c"]);
    const keyB = compositeKey(["a", "b\u0000c"]);
    expect(keyA).toBe('["a\\u0000b","c"]');
    expect(keyB).toBe('["a","b\\u0000c"]');
    expect(keyA).not.toBe(keyB);
  });

  it("prevents collisions when values contain delimiters like commas", () => {
    const keyA = compositeKey(["a,b", "c"]);
    const keyB = compositeKey(["a", "b,c"]);
    expect(keyA).not.toBe(keyB);
  });

  it("distinguishes numbers from numeric strings", () => {
    expect(compositeKey([1])).toBe("[1]");
    expect(compositeKey(["1"])).toBe('["1"]');
    expect(compositeKey([1])).not.toBe(compositeKey(["1"]));
  });

  it("accepts readonly array inputs", () => {
    const parts: readonly (string | number)[] = ["entry", 123];
    expect(compositeKey(parts)).toBe('["entry",123]');
  });
});
