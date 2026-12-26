import { describe, expect, it, vi } from "vitest";
import * as jsonStringBytes from "./jsonStringByteLength.js";
import { freezeJsonSnapshot } from "./immutableJson.js";
import type { JsonValue } from "./jsonValue.js";
import canonicalize from "canonicalize";

import {
  bufferedJsonParts,
  canonicalJsonParts,
  jsonParts,
  jsonByteLength,
  jsonStringCodeUnits,
  jsonTextCodeUnits,
  equalJsonText,
} from "./jsonSerialization.js";

const expectComparisonError = (
  left: unknown,
  right: unknown,
  reason: string,
) => {
  expect(() => equalJsonText(left, right)).toThrow(reason);
};

const expectNativeJson = (value: unknown): void => {
  const text = JSON.stringify(value);
  expect(jsonByteLength(value)).toBe(Buffer.byteLength(text, "utf8"));
  expect(jsonTextCodeUnits(value)).toBe(text.length);
  expect([...bufferedJsonParts(jsonParts(value))].join("")).toBe(
    JSON.stringify(value),
  );
  expect([...jsonParts(value, true)].join("")).toBe(
    JSON.stringify(value, null, 2),
  );
};

it.each([
  "a".repeat(31),
  "a".repeat(32),
  "a".repeat(64),
  "中文😀".repeat(16),
  '"\\\t\u0000' + "a".repeat(64),
  "a".repeat(32) + "😀\ud800X\udc00😀",
  "a".repeat(64) + "\ud800",
])("matches native JSON string size for %j", (value) => {
  expect(jsonStringCodeUnits(value)).toBe(JSON.stringify(value).length);
});

describe("streamed JSON representation", () => {
  it.each([
    null,
    true,
    -0,
    [1, false, null, 'quotes: " / slash: \\ / newline: \n'],
    { nested: { value: "中文 😀 \ud800" }, items: [1, 2] },
    JSON.parse('{"__proto__":{"value":1},"constructor":2,"10":3,"2":4}'),
  ])("matches native JSON for ordinary values: %j", expectNativeJson);

  it("measures exact UTF-8 bytes at the budget and stops after exceeding it", () => {
    const value = ["雪", "x".repeat(20_000)];
    const exact = Buffer.byteLength(JSON.stringify(value), "utf8");
    expect(jsonByteLength(value, exact)).toBe(exact);
    const bounded = jsonByteLength(value, 2);
    expect(bounded).toBeGreaterThan(2);
    expect(bounded).toBeLessThan(exact);
  });

  it("stops measuring before reading members beyond an exhausted byte budget", () => {
    const value = {
      rows: [{ label: "雪😀", skipped: undefined }, { label: "second" }],
      get later() {
        throw new Error("unexpected read past budget");
      },
    };
    const budget = Buffer.byteLength('{"rows":[{"label":"雪😀"}]');
    expect(jsonByteLength(value, budget)).toBeGreaterThan(budget);
    expect(() => jsonByteLength(value)).toThrow("unexpected read past budget");
  });

  it("bounds escaping work for long roots, keys and values by the remaining bytes", () => {
    const block = "\u0000".repeat(8192);
    const long = block + "😀";
    for (const value of [long, { name: long }, { [long]: true }]) {
      const exact = Buffer.byteLength(JSON.stringify(value));
      const stringify = vi.spyOn(JSON, "stringify");
      try {
        for (const budget of [32, 9000])
          expect(jsonByteLength(value, budget)).toBeGreaterThan(budget);
        expect(stringify).not.toHaveBeenCalledWith(block);
      } finally {
        stringify.mockRestore();
      }
      expect(jsonByteLength(value, exact)).toBe(exact);
      expect(jsonByteLength(value, exact - 1)).toBeGreaterThan(exact - 1);
    }
  });

  it("counts punctuation, escapes and repeated subtrees at the exact cutoff", () => {
    const shared = {
      ['名"']: ["雪😀", "\u0000", "\ud800", -0, 1e21],
      omit: undefined,
    };
    const value = [shared, {}, [], { nested: shared }];
    const text = JSON.stringify(value);
    const bytes = Buffer.byteLength(text);
    expect(jsonTextCodeUnits(value)).toBe(text.length);
    for (let budget = 0; budget < bytes; budget++) {
      const measured = jsonByteLength(value, budget);
      expect(measured).toBeGreaterThan(budget);
      expect(measured).toBeLessThanOrEqual(bytes);
    }
    expect(jsonByteLength(value, bytes)).toBe(bytes);
  });

  it("rejects cycles and invalid array members during measurement", () => {
    const cycle: unknown[] = [];
    cycle.push(cycle);
    for (const measure of [jsonByteLength, jsonTextCodeUnits]) {
      expect(() => measure(cycle)).toThrow("circular reference");
      expect(() => measure([undefined])).toThrow("ordinary JSON values");
    }
  });

  it("sizes scalars and bounded UTF-8 output across the string chunk boundary", () => {
    for (const value of [null, true, -0, 1e21, "é😀\n", "\0".repeat(8192)]) {
      const json = JSON.stringify(value);
      expect(jsonByteLength(value, 0)).toBe(Buffer.byteLength(json));
      expect(jsonTextCodeUnits(value)).toBe(json.length);
    }
    const long = "x".repeat(8191) + "😀";
    const json = JSON.stringify(long);
    expect(jsonByteLength(long, 0)).toBe(1);
    expect(jsonByteLength(long)).toBe(Buffer.byteLength(json));
    expect(jsonTextCodeUnits(long)).toBe(json.length);
  });

  it("preserves surrogate pairs across string and buffer boundaries", () => {
    const value = { text: `${"x".repeat(8190)}😀${'中文\n"'.repeat(20000)}` };
    expectNativeJson(value);
    const parts = [...bufferedJsonParts(jsonParts(value))];
    expect(
      Buffer.concat(parts.map((part) => Buffer.from(part))).toString(),
    ).toBe(JSON.stringify(value));
    expect(JSON.parse(parts.join(""))).toEqual(value);
  });

  it("preserves escaped UTF-16 code units in saved keys and values", () => {
    expect([...canonicalJsonParts({ "\ud800": "\udc00" })].join("")).toBe(
      '{"\\ud800":"\\udc00"}',
    );
  });

  it("preserves repeated escaped keys around long and unique row keys", () => {
    const key = '名"\n\\😀';
    const rows = [
      { [key]: 1 },
      ...Array.from({ length: 1024 }, (_, index) => ({
        ["field-" + String(index)]: index,
      })),
      { ["k".repeat(8191) + "😀"]: true },
      { [key]: 2 },
    ];
    expectNativeJson(rows);
    expect([...canonicalJsonParts(rows)].join("")).toBe(JSON.stringify(rows));
  });

  it("keeps canonical order when rows of equal width change keys", () => {
    const rows = [
      { z: 1, a: 2, "😀": 3 },
      { z: 4, a: 5, "😀": 6 },
      { z: 7, a: 8, "😀": 9 },
      { z: 10, b: 11, "\ue000": 12 },
      { a: 13, "😀": 14, z: 15 },
    ];
    expect([...canonicalJsonParts(rows)].join("")).toBe(canonicalize(rows));
    expectNativeJson(rows);
  });

  it("matches existing canonical bytes for numeric keys, Unicode, and shared values", () => {
    const shared = { z: -0, a: [1e-7, 1e30, "雪😀"] };
    const ownKeys: unknown = JSON.parse(
      '{"__proto__":1,"constructor":2,"10":3,"2":4}',
    );
    const value = {
      z: shared,
      a: shared,
      keys: ownKeys,
      long: '雪😀"'.repeat(20000),
    };
    expect([...bufferedJsonParts(canonicalJsonParts(value))].join("")).toBe(
      canonicalize(value),
    );
  });
});

describe("iterative JSON encoding", () => {
  it("matches native JSON for long keys, omitted members, and deep nesting", () => {
    let deep: unknown = { leaf: [1, "two", null] };
    for (let level = 0; level < 500; level += 1)
      deep = level % 2 === 0 ? [deep, level] : { [`k${String(level)}`]: deep };
    const value = {
      [`${"k".repeat(9000)}😀`]: { nested: ["x".repeat(20000), {}, []] },
      omitted: undefined,
      method: () => 1,
      symbol: Symbol("ignored"),
      deep,
    };
    expectNativeJson(value);
  });

  it("rejects values native JSON would not encode as ordinary JSON", () => {
    expect(() => [...jsonParts([1, undefined])]).toThrow(
      "ordinary JSON values",
    );
    expect(() => [...jsonParts({ value: Number.NaN })]).toThrow(
      "ordinary JSON values",
    );
    expect(() => [...jsonParts({ value: new Date(0) })]).toThrow(
      "ordinary JSON objects",
    );
  });

  it("emits deep pretty JSON indentation in bounded parts", () => {
    const depth = 10_000;
    let value: unknown = 0;
    for (let index = 0; index < depth; index += 1) value = [value];
    let characters = 0;
    let largestPart = 0;
    for (const part of jsonParts(value, true)) {
      characters += part.length;
      largestPart = Math.max(largestPart, part.length);
    }
    expect(characters).toBe(2 * depth * depth + 4 * depth + 1);
    expect(largestPart).toBeLessThanOrEqual(16 * 1024);
  });

  it("yields bounded parts before reading later members", () => {
    const value: Record<string, unknown> = { first: "x".repeat(100_000) };
    Object.defineProperty(value, "later", {
      enumerable: true,
      get() {
        throw new Error("later members must not be read yet");
      },
    });
    const parts = jsonParts(value);
    const first = parts.next();
    expect(first.done).toBe(false);
    expect(first.value?.length).toBeLessThanOrEqual(64 * 1024);
    const small = Object.fromEntries(
      Array.from({ length: 10_000 }, (_, index) => [
        `k${String(index)}`,
        index,
      ]),
    );
    const smallParts = [...jsonParts(small)];
    expect(smallParts.join("")).toBe(JSON.stringify(small));
    expect(smallParts.length).toBeLessThan(20);
  });
});

describe("JSON text equality without whole-document strings", () => {
  it.each([
    [null, null],
    [-0, 0],
    [
      { first: 1, omitted: undefined, second: 2 },
      { first: 1, second: 2 },
    ],
    [
      { first: 1, second: 2 },
      { second: 2, first: 1 },
    ],
    [
      { ["\u0000".repeat(9000)]: "\u0001😀\ud800".repeat(20000) },
      { ["\u0000".repeat(9000)]: "\u0001😀\ud800".repeat(20000) },
    ],
    ["prefix".repeat(20000) + "a", "prefix".repeat(20000) + "b"],
    ["prefix".repeat(20000), "prefix".repeat(20000) + "a"],
  ])("preserves native JSON comparison semantics", (left, right) => {
    expect(equalJsonText(left, right)).toBe(
      JSON.stringify(left) === JSON.stringify(right),
    );
  });

  it("matches native JSON equality and rejection semantics across identical references and invalid values", async () => {
    const { freezeJsonSnapshot } = await import("./immutableJson.js");
    const frozen = freezeJsonSnapshot({
      nested: [1, { label: "ok", flags: [true, false, null] }],
    });
    const clone = structuredClone(frozen);
    expect(equalJsonText(frozen, frozen)).toBe(true);
    expect(equalJsonText(frozen, clone)).toBe(true);
    expect(equalJsonText({ x: 1, y: {} }, { x: 1, y: [] })).toBe(false);
    expect(equalJsonText([1], [1, 2])).toBe(false);
    expectComparisonError([1, undefined], [1, 2], "ordinary JSON values");
    expectComparisonError(
      { v: Number.NaN },
      { v: Number.NaN },
      "ordinary JSON values",
    );
    expectComparisonError("x", new Date(0), "ordinary JSON objects");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expectComparisonError(circular, circular, "circular reference");
  });

  it("rejects non-JSON values and cycles across unequal keys, extra elements, and type mismatches", async () => {
    const { freezeJsonSnapshot } = await import("./immutableJson.js");
    const frozen = freezeJsonSnapshot({ nested: [1, "ok"] });
    expect(equalJsonText([1, frozen], [2, frozen])).toBe(false);
    expect(equalJsonText({ a: 1, omitted: undefined }, { b: 1 })).toBe(false);

    expectComparisonError({ a: Number.NaN }, { b: 1 }, "ordinary JSON values");
    expectComparisonError(
      { a: 1 },
      { b: new Date(0) },
      "ordinary JSON objects",
    );
    expectComparisonError(
      { a: 1, b: Number.POSITIVE_INFINITY },
      { a: 2, b: 1 },
      "ordinary JSON values",
    );
    expectComparisonError({ a: 1n }, { b: 1 }, "ordinary JSON values");
    expectComparisonError(
      { a: 1, b: { nested: [1, undefined] } },
      { a: 2, b: 3 },
      "ordinary JSON values",
    );

    expectComparisonError([], [new Date(0)], "ordinary JSON objects");
    expectComparisonError([], [1, undefined], "ordinary JSON values");
    expectComparisonError([1, Number.NaN], [1], "ordinary JSON values");
    expectComparisonError([1, () => 1], [1], "ordinary JSON values");
    expectComparisonError([1, Symbol("s")], [1], "ordinary JSON values");
    expectComparisonError({}, { a: new Date(0) }, "ordinary JSON objects");

    expectComparisonError("x", Number.NaN, "ordinary JSON values");
    expectComparisonError("x", { a: Number.NaN }, "ordinary JSON values");
    expectComparisonError(1, [new Date(0)], "ordinary JSON objects");
    expectComparisonError([new Date(0)], {}, "ordinary JSON objects");
    expectComparisonError([], { a: Number.NaN }, "ordinary JSON values");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expectComparisonError({ a: circular }, { b: 1 }, "circular reference");
  });
});

describe("shared JSON size measurement", () => {
  it("measures repeated row keys once while charging each value and separator", () => {
    const key = '名"\n😀';
    const rows = [
      { [key]: 1, count: 2 },
      { other: 3, count: 4 },
      { [key]: null, count: false },
    ];
    const text = JSON.stringify(rows);
    const bytes = Buffer.byteLength(text);
    const measure = vi.spyOn(jsonStringBytes, "jsonStringByteLength");
    try {
      expect(jsonByteLength(rows, bytes)).toBe(bytes);
      expect(
        measure.mock.calls.filter(([value]) => value === key),
      ).toHaveLength(1);
    } finally {
      measure.mockRestore();
    }
    expect(jsonTextCodeUnits(rows)).toBe(text.length);
    for (let budget = 0; budget < bytes; budget++) {
      const measured = jsonByteLength(rows, budget);
      expect(measured).toBeGreaterThan(budget);
      expect(measured).toBeLessThanOrEqual(bytes);
    }
  });

  it("charges every occurrence but measures shared snapshot branches once per depth", () => {
    const leaf = { label: "雪😀\n" };
    let tree: JsonValue = leaf;
    for (let depth = 0; depth < 10; depth++) tree = [tree, tree];
    const snapshot = freezeJsonSnapshot(tree);
    const text = JSON.stringify(snapshot);
    const bytes = Buffer.byteLength(text);
    const keys = vi.spyOn(Object, "keys");
    try {
      const measured = jsonByteLength(snapshot);
      const units = jsonTextCodeUnits(snapshot);
      const visits = keys.mock.calls.filter(([value]) => value === leaf).length;
      expect(measured).toBe(bytes);
      expect(units).toBe(text.length);
      expect(visits).toBe(2);
    } finally {
      keys.mockRestore();
    }
    expect(jsonByteLength(snapshot, bytes)).toBe(bytes);
    expect(jsonByteLength(snapshot, bytes - 1)).toBeGreaterThan(bytes - 1);
  });

  it("reads repeated objects with changing members outside immutable snapshots", () => {
    let reads = 0;
    const row = Object.freeze({
      get name() {
        return ++reads === 1 ? "a" : "second";
      },
    });
    const expected = JSON.stringify([{ name: "a" }, { name: "second" }]);
    expect(jsonByteLength([row, row])).toBe(Buffer.byteLength(expected));
    reads = 0;
    expect(jsonTextCodeUnits([row, row])).toBe(expected.length);
  });

  it("reuses a wrapped snapshot without caching its mutable siblings", () => {
    const leaf = { label: "雪😀\n" };
    const snapshot = freezeJsonSnapshot([leaf, leaf]);
    let reads = 0;
    const sibling = Object.freeze({
      get label() {
        return ++reads === 1 ? "a" : "second";
      },
    });
    const value = [snapshot, sibling, sibling, snapshot];
    const text = JSON.stringify([
      snapshot,
      { label: "a" },
      { label: "second" },
      snapshot,
    ]);
    const keys = vi.spyOn(Object, "keys");
    try {
      const bytes = jsonByteLength(value);
      const visits = keys.mock.calls.filter(([item]) => item === leaf).length;
      expect(bytes).toBe(Buffer.byteLength(text));
      expect(reads).toBe(2);
      expect(visits).toBe(1);
    } finally {
      keys.mockRestore();
    }
    reads = 0;
    expect(jsonTextCodeUnits(value)).toBe(text.length);
  });

  it("replaces a completed branch when another object occupies its depth", () => {
    const row = { id: 1 };
    const other = { id: "雪", flags: [true, false] };
    const snapshot = freezeJsonSnapshot([
      row,
      row,
      other,
      other,
      row,
      [row, row],
    ]);
    const text = JSON.stringify(snapshot);
    const bytes = Buffer.byteLength(text);
    expect(jsonTextCodeUnits(snapshot)).toBe(text.length);
    for (let budget = 0; budget < bytes; budget++) {
      const measured = jsonByteLength(snapshot, budget);
      expect(measured).toBeGreaterThan(budget);
      expect(measured).toBeLessThanOrEqual(bytes);
    }
    expect(jsonByteLength(snapshot, bytes)).toBe(bytes);
  });
});
