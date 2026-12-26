import { expect, it, vi } from "vitest";

import { jsonStringByteLength } from "./jsonStringByteLength.js";

it("matches native JSON encoding for every individual UTF-16 code unit", () => {
  const mismatches: number[] = [];
  for (let unit = 0; unit <= 0xffff; unit += 1) {
    const value = String.fromCharCode(unit);
    if (
      jsonStringByteLength(value) !== Buffer.byteLength(JSON.stringify(value))
    )
      mismatches.push(unit);
  }
  expect(mismatches).toEqual([]);
});

it("counts adjacent surrogates, escapes and multibyte text as native JSON encodes them", () => {
  const fragments = [
    "",
    "a",
    "\u0000",
    "\b\t\n\f\r",
    '"\\',
    "é",
    "€",
    "\ud7ff",
    "\ue000",
    "\ud800",
    "\udbff",
    "\udc00",
    "\udfff",
    "😀",
  ];
  const mismatches: string[] = [];
  for (const left of fragments)
    for (const right of fragments) {
      const value = left + right;
      if (
        jsonStringByteLength(value) !== Buffer.byteLength(JSON.stringify(value))
      )
        mismatches.push(value);
    }
  expect(mismatches).toEqual([]);
});

it("preserves exact length and budget overflow for long path-like strings", () => {
  const path = "fixtures/segment-0123456789/".repeat(80);
  for (const tail of ["", '"', "\\", "\n", "é𐐷", 'é"𐐷', "\ud800"]) {
    const value = path + tail;
    const expected = Buffer.byteLength(JSON.stringify(value));
    expect(jsonStringByteLength(value, expected)).toBe(expected);
    expect(jsonStringByteLength(value, expected - 1)).toBeGreaterThan(
      expected - 1,
    );
    expect(jsonStringByteLength(value, 128)).toBeGreaterThan(128);
  }
});

it("preserves byte counts when a surrogate pair crosses a measurement chunk", () => {
  const value = '"' + "a".repeat(8190) + "😀" + "\\\u0000é中".repeat(5000);
  const exact = Buffer.byteLength(JSON.stringify(value), "utf8");
  for (const budget of [8191, 8192, 8193, 8194, 8195, 8198, exact - 1, exact]) {
    let expected = 2;
    for (const character of value) {
      if (expected > budget) break;
      expected += Buffer.byteLength(JSON.stringify(character), "utf8") - 2;
    }
    expect(jsonStringByteLength(value, budget)).toBe(expected);
  }
  expect(jsonStringByteLength(value)).toBe(exact);
});

it("checks remaining bytes before encoding a suffix of unpaired surrogates", () => {
  const prefix = "a".repeat(8192);
  const suffix = "\ud800".repeat(1024);
  const budget = prefix.length + 2 + 1536;
  const stringify = vi.spyOn(JSON, "stringify");
  try {
    const size = jsonStringByteLength(prefix + suffix, budget);
    expect(stringify).not.toHaveBeenCalledWith(suffix);
    expect(size).toBe(budget + 6);
  } finally {
    stringify.mockRestore();
  }
});

it("counts sparse and dense controls across a chunk and a byte limit", () => {
  for (const block of ["abc\b\t\n\f\r".repeat(1024), "\t".repeat(8192)]) {
    const value = block + "\r\n" + block;
    const bytes = Buffer.byteLength(JSON.stringify(block));
    expect(jsonStringByteLength(value, bytes + 1)).toBe(bytes + 2);
    expect(jsonStringByteLength(value, bytes + 3)).toBe(bytes + 4);
    expect(jsonStringByteLength(value)).toBe(
      Buffer.byteLength(JSON.stringify(value)),
    );
  }
});
