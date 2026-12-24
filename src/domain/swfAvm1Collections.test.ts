import { it, expect } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const push = (...bytes: number[]) => [0x96, bytes.length, 0, ...bytes];
const word = (text: string) => [0, ...Buffer.from(text), 0];
const num = (n: number) => [7, n, 0, 0, 0];
const read = (bytes: number[], version = 7, budget = 4096) =>
  inferAvm1(Buffer.from([...bytes, 0]), version, new Budget(budget));
const pair = (key: string, value: number) => [...word(key), ...num(value)];

it("prints the first popped element first for a stored array", () => {
  expect(
    read([
      ...push(...word("points"), ...num(30), ...num(20), ...num(10), ...num(3)),
      0x42,
      0x1d,
    ]),
  ).toEqual({ status: "inferred", source: "points = [10, 20, 30];" });
});
it("pairs values and keys in the order AVM1 consumes them", () => {
  expect(
    read([
      ...push(
        ...word("style"),
        ...pair("size", 4),
        ...word("label"),
        ...word("hi"),
        ...num(2),
      ),
      0x43,
      0x3c,
    ]),
  ).toEqual({
    status: "inferred",
    source: 'var style = { "label": "hi", "size": 4 };',
  });
});
it.each([
  [0x42, "[]"],
  [0x43, "{}"],
] as const)("can trace an empty literal %i", (op, label) => {
  expect(read([...push(...num(0)), op, 0x26], 5)).toEqual({
    status: "inferred",
    source: "trace(" + label + ");",
  });
});
it("keeps a nested literal as one call argument", () => {
  expect(
    read([
      ...push(...word("list"), 3, 2, 5, 1, ...num(3)),
      0x42,
      ...push(...num(1)),
      0x43,
      ...push(...num(1), ...word("show")),
      0x3d,
      0x17,
    ]),
  ).toEqual({
    status: "inferred",
    source: 'show({ "list": [true, null, undefined] });',
  });
});
it("handles escaped and pooled keys", () => {
  expect(
    read([
      0x88,
      5,
      0,
      1,
      0,
      34,
      10,
      0,
      ...push(8, 0, ...num(1), ...num(1)),
      0x43,
      0x26,
    ]),
  ).toEqual({ status: "inferred", source: 'trace({ "\\\"\\n": 1 });' });
});
it.each([0x42, 0x43])(
  "checks count and stack extent before allocating %i",
  (op) => {
    for (const bytes of [
      [op],
      [...push(...num(1)), op],
      [...push(7, 255, 255, 255, 127), op],
    ])
      expect(read(bytes)).toMatchObject({ status: "malformed" });
    expect(read([...push(7, 255, 255, 255, 255), op])).toMatchObject({
      status: "unsupported",
    });
    expect(read([...push(...word("2")), op])).toMatchObject({
      status: "unsupported",
    });
    expect(read([...push(...num(0)), op, 0x26], 4)).toMatchObject({
      status: "unsupported",
    });
  },
);
it.each(["__proto__", "label"])(
  "declines a prototype mutation or duplicate key %s",
  (key) => {
    expect(
      read([
        ...push(...pair(key, 1), ...pair("label", 2), ...num(2)),
        0x43,
        0x26,
      ]),
    ).toMatchObject({ status: "unsupported" });
  },
);
it("respects case-insensitive earlier movies", () => {
  const bytes = [
    ...push(...pair("Name", 1), ...pair("name", 2), ...num(2)),
    0x43,
    0x26,
  ];
  expect(read(bytes, 6)).toMatchObject({ status: "unsupported" });
  expect(read(bytes, 7)).toMatchObject({ status: "inferred" });
});
it("declines ambiguous keys and reordered reads", () => {
  expect(
    read([...push(...num(2), ...num(3), ...num(1)), 0x43, 0x26]),
  ).toMatchObject({ status: "unsupported" });
  expect(
    read([
      ...push(...word("x")),
      0x1c,
      ...push(...num(2), ...num(2)),
      0x42,
      0x26,
    ]),
  ).toMatchObject({ status: "unsupported" });
});
it("charges the literal and the surrounding expression", () => {
  const bytes = [...push(...word("hello"), ...num(1)), 0x42, 0x26];
  expect(read(bytes, 7, bytes.length + 11)).toMatchObject({
    status: "limited",
  });
});
