import { expect, it, vi } from "vitest";
import {
  createJsonValueByteSizer,
  jsonValueByteLength,
  jsonValueByteLengthSteps,
  rememberJsonValueByteLength,
} from "./jsonValueByteLength.js";
import type { JsonValue } from "./jsonValue.js";
import { freezeJsonSnapshot } from "./immutableJson.js";

it("matches native UTF-8 serialization for keys, repeated values and nested JSON", () => {
  const text = '雪🧪"\\\n\u0001\ud800';
  const values: JsonValue[] = [
    null,
    true,
    false,
    -0,
    1e25,
    Number.NaN,
    { [text]: [text, text, {}, [], { count: 12345, absent: null }] },
  ];
  for (const value of values)
    expect(jsonValueByteLength(value)).toBe(
      Buffer.byteLength(JSON.stringify(value)),
    );
});

it("preserves exact admission and stops at a proven byte-budget overflow", () => {
  const value = {
    names: ["雪".repeat(1000), "\u0001".repeat(1000)],
    rows: [1, 2, 3],
  };
  const exact = Buffer.byteLength(JSON.stringify(value));
  expect(jsonValueByteLength(value, exact)).toBe(exact);
  for (const budget of [-1, 0, 1, 64, exact - 1]) {
    const measured = jsonValueByteLength(value, budget);
    expect(measured).toBeGreaterThan(budget);
    expect(measured).toBeLessThanOrEqual(exact);
  }
  const visit = () => {
    throw new Error("Budget overflow must stop later traversal");
  };
  const owned = {
    first: "\u0001".repeat(1000),
    get later() {
      return visit();
    },
  };
  expect(jsonValueByteLength(owned, 32)).toBeGreaterThan(32);
});

it("rejects oversized strings and row keys without encoding a prefix", () => {
  const text = "x".repeat(64 * 1024) + "雪😀";
  const budget = 50 * 1024;
  const sizeRow = createJsonValueByteSizer();
  expect(jsonValueByteLength(text, 0)).toBe(2);
  expect(jsonValueByteLength(text, budget + 0.5)).toBe(budget + 1);
  for (const value of [text, { field: text }, { [text]: true }]) {
    const exact = Buffer.byteLength(JSON.stringify(value));
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      for (const size of [jsonValueByteLength, sizeRow]) {
        const measured = size(value, budget);
        expect(measured).toBeGreaterThan(budget);
        expect(measured).toBeLessThan(exact);
      }
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
    expect(sizeRow(value, exact - 1)).toBeGreaterThan(exact - 1);
    expect(sizeRow(value, exact)).toBe(exact);
  }
});

it("yields during exact sizing and reuses the completed immutable size", () => {
  const text = '雪🧪"\\\n\u0001\ud800';
  const root = freezeJsonSnapshot({
    rows: Array.from({ length: 768 }, (_, index) => ({ index, text })),
    payload: text.repeat(16 * 1024),
  });
  const exact = Buffer.byteLength(JSON.stringify(root));
  const interrupted = jsonValueByteLengthSteps(root);
  expect(interrupted.next().done).toBe(false);
  interrupted.return(0);
  const steps = jsonValueByteLengthSteps(root);
  let step = steps.next();
  expect(step.done).toBe(false);
  while (!step.done) step = steps.next();
  expect(step.value).toBe(exact);
  expect(jsonValueByteLengthSteps(root).next()).toEqual({
    done: true,
    value: exact,
  });
});

it("returns a remembered root's size without walking it, and looks up only the root", () => {
  const member = Object.freeze({ text: "雪" });
  const root = Object.freeze({ member });
  const exact = Buffer.byteLength(JSON.stringify(root));
  rememberJsonValueByteLength(member, 1);
  expect(jsonValueByteLength(root)).toBe(exact);
  rememberJsonValueByteLength(root, exact + 1000);
  expect(jsonValueByteLength(root)).toBe(exact + 1000);
  expect(jsonValueByteLength(root, 0)).toBe(exact + 1000);
  expect(jsonValueByteLength({ ...root })).toBe(exact);
});

it("does not read array elements after structure or a prior value proves overflow", () => {
  for (const prefix of [[], ["雪".repeat(12)]]) {
    const values: JsonValue[] = [...prefix];
    Object.defineProperty(values, values.length, {
      get() {
        throw new Error("unexpected read");
      },
    });
    const budget = prefix.length === 0 ? 1 : 10;
    expect(jsonValueByteLength(values, budget)).toBeGreaterThan(budget);
  }
});

it("reuses only complete key measurements across row budgets", () => {
  const size = createJsonValueByteSizer();
  const name = '雪🧪"\\\n\u0001\ud800';
  const row = { [name]: "value" };
  const exact = Buffer.byteLength(JSON.stringify(row));
  const tight = 4;

  expect(size(row, tight)).toBeGreaterThan(tight);
  expect(size(row, exact)).toBe(exact);
  expect(size([row, row])).toBe(Buffer.byteLength(JSON.stringify([row, row])));

  const later = {
    get [name](): never {
      throw new Error("A key that exceeds the budget must skip its value");
    },
  };
  expect(size(later, tight)).toBeGreaterThan(tight);
});
