import { it, expect } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const push = (...bytes: number[]) => [0x96, bytes.length, 0, ...bytes];
const word = (text: string) => [0, ...Buffer.from(text), 0];
const num = (n: number) => [7, n, 0, 0, 0];
const read = (bytes: number[], version = 7, budget = 4096) =>
  inferAvm1(Buffer.from([...bytes, 0]), version, new Budget(budget));
const pair = (key: string, value: number) => [...word(key), ...num(value)];

it("keeps computed collection reads separate from timeline registers", () => {
  const save = [...push(...num(7)), 0x87, 1, 0, 0, 0x17];
  const array = [...push(...num(20), ...num(10), ...num(2)), 0x42];
  const object = [...push(...pair("register0", 12), ...num(1)), 0x43];
  const index = [...push(...word("index")), 0x1c];
  const access = [
    ...array,
    ...index,
    0x4e,
    0x26,
    ...object,
    ...push(...word("register0")),
    0x4e,
    0x26,
  ];
  const lines =
    'trace(([10, 20])[index]);\ntrace(({ register0: 12 })["register0"]);';
  expect(read([...save, ...access])).toEqual({
    status: "inferred",
    source: "var register0 = 7;\n" + lines,
  });
  expect(read([...access, ...save])).toEqual({
    status: "inferred",
    source: lines + "\nvar register0 = 7;",
  });
});
it("still declines a computed access through an unknown receiver", () => {
  expect(
    read([
      ...push(...num(7)),
      0x87,
      1,
      0,
      0,
      0x17,
      ...push(...word("target")),
      0x1c,
      ...push(...word("index")),
      0x1c,
      0x4e,
      0x26,
    ]),
  ).toMatchObject({ status: "unsupported" });
});

it("prints the first popped element first for a stored array", () => {
  expect(
    read([
      ...push(...word("points"), ...num(30), ...num(20), ...num(10), ...num(3)),
      0x42,
      0x1d,
    ]),
  ).toEqual({ status: "inferred", source: "points = [10, 20, 30];" });
});
it("keeps the spelling of identifier keys in earlier movies", () => {
  const values = [
    ...push(
      ...pair("Blue2", 12),
      ...pair("$red", 9),
      ...pair("_green", 4),
      ...num(3),
    ),
    0x43,
    0x26,
  ];
  expect(read(values, 6)).toEqual({
    status: "inferred",
    source: "trace({ Blue2: 12, $red: 9, _green: 4 });",
  });
});

it.each(["get", "set", "to", "as", "true", "super", "int", "namespace"])(
  "allows %s where MTASC expects a property name",
  (key) => {
    expect(read([...push(...pair(key, 2), ...num(1)), 0x43, 0x26])).toEqual({
      status: "inferred",
      source: "trace({ " + key + ": 2 });",
    });
  },
);

it.each([
  "",
  "2d",
  "left-right",
  "a b",
  "class",
  "new",
  "switch",
  "var",
  "on",
  "onClipEvent",
  "ifFrameLoaded",
  "tellTarget",
  "intrinsic",
  "and",
  "or",
  "not",
  "eq",
  "ne",
  "ge",
  "le",
  "gt",
  "lt",
])("keeps quotes when MTASC rejects %j as a property name", (key) => {
  expect(read([...push(...pair(key, 2), ...num(1)), 0x43, 0x26])).toEqual({
    status: "inferred",
    source: 'trace({ "' + key + '": 2 });',
  });
});

it("keeps object pairs in the order MTASC pushes them", () => {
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
    source: 'var style = { size: 4, label: "hi" };',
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
it("keeps object order independent of array and call order", () => {
  expect(
    read([
      ...push(...num(9), ...word("list"), 3, 2, 5, 1, ...num(3)),
      0x42,
      ...push(...pair("sort by", 1), ...num(2)),
      0x43,
      ...push(...num(2), ...word("show")),
      0x3d,
      0x17,
    ]),
  ).toEqual({
    status: "inferred",
    source: 'show({ list: [true, null, undefined], "sort by": 1 }, 9);',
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
