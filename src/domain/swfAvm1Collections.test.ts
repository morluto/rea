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

const call = (name: string) => [...push(...num(0), ...word(name)), 0x3d];
const arrayOf = (count: number) => [...push(...num(count)), 0x42];
const inside = (code: number[], parameter?: string) => {
  const header = [
    ...Buffer.from("build"),
    0,
    parameter ? 1 : 0,
    0,
    ...(parameter ? [...Buffer.from(parameter), 0] : []),
    code.length & 255,
    code.length >> 8,
  ];
  return [0x9b, header.length, 0, ...header, ...code];
};

it("evaluates calls in bytecode order and puts their results in array order", () => {
  const array = [
    ...call("first"),
    ...push(...num(5)),
    ...call("last"),
    ...arrayOf(3),
  ];
  const body = [...array, 0x26, ...call("next"), ...arrayOf(1), 0x3e];
  expect(read(inside(body))).toEqual({
    status: "inferred",
    source: [
      "var build = function() {",
      "  var element2 = first();",
      "  var element1 = last();",
      "  trace([element1, 5, element2]);",
      "  element1 = next();",
      "  return [element1];",
      "};",
    ].join("\n"),
  });
});

it.each([6, 7, 8])(
  "preserves the prefix and arguments of an array join in SWF %i",
  (version) => {
    const body = [
      ...push(...word("x="), ...word(","), ...num(1)),
      ...call("right"),
      ...call("left"),
      ...arrayOf(2),
      ...push(...word("join")),
      0x52,
      0x47,
      0x26,
    ];
    expect(read(inside(body), version)).toEqual({
      status: "inferred",
      source: [
        "var build = function() {",
        "  var element2 = right();",
        "  var element1 = left();",
        '  trace(("x=" + ([element1, element2])["join"](",")));',
        "};",
      ].join("\n"),
    });
  },
);

it("never moves a call before an earlier effect, lookup or conditional", () => {
  const array = [...call("late"), ...arrayOf(1)];
  const load = [...push(...word("value")), 0x1c];
  const skipped = [...array, 0x26];
  for (const code of [
    [...load, ...array, 0x47, 0x26],
    [...call("early"), ...array, 0x47, 0x26],
    [...load, ...call("late"), ...arrayOf(2), 0x26],
    [...push(...word("key")), ...call("late"), ...push(...num(1)), 0x43, 0x26],
    [...call("late"), ...push(...num(1), ...word("other")), 0x3d, 0x26],
    [...push(5, 1), 0x9d, 2, 0, skipped.length, 0, ...skipped],
  ])
    expect(read(inside(code))).toMatchObject({ status: "unsupported" });
  expect(read(skipped)).toMatchObject({ status: "unsupported" });
});

it("keeps array temporaries separate from parameters, locals and captured names", () => {
  const array = [...call("make"), ...arrayOf(1), 0x26];
  const lookup = [...push(...word("element1")), 0x1c, 0x26];
  for (const body of [
    [...array, ...lookup],
    [...lookup, ...array],
    [...inside(lookup), ...array],
    [...array, ...inside(lookup)],
    [...push(...word("element1")), 0x41, ...array],
  ])
    expect(read(inside(body))).toMatchObject({ status: "unsupported" });
  expect(read(inside(array, "element1"))).toMatchObject({
    status: "unsupported",
  });
  expect(read(inside(array, "Element1"), 6)).toMatchObject({
    status: "unsupported",
  });
  expect(read(inside(array, "Element1"), 7)).toMatchObject({
    status: "inferred",
  });
});

it("does not reuse a call result inside the same expression", () => {
  const captured = [...call("run"), ...arrayOf(1)];
  for (const body of [
    [...captured, ...arrayOf(1), 0x26],
    [...captured, ...push(...num(1), ...word("pass")), 0x3d, 0x26],
    [...captured, ...call("again"), ...arrayOf(1), 0x47, 0x26],
  ])
    expect(read(inside(body))).toMatchObject({ status: "unsupported" });
});

it("keeps calls in a loop test inside the loop", () => {
  const test = [...call("poll"), ...arrayOf(1), ...push(...num(0)), 0x4e];
  const jump = -(test.length + 10);
  const body = [...test, 0x9d, 2, 0, 5, 0, 0x99, 2, 0, jump & 255, 255];
  expect(read(inside(body))).toEqual({
    status: "inferred",
    source: [
      "var build = function() {",
      "  while (true) {",
      "    var element1 = poll();",
      "    if (([element1])[0]) { break; }",
      "  }",
      "};",
    ].join("\n"),
  });
});

it("charges temporary assignments and rejects a missing call result", () => {
  const calls = [...call("one"), ...call("two")];
  const bytes = inside([...calls, ...arrayOf(2), 0x3e]);
  expect(read(bytes, 7, bytes.length + 35)).toMatchObject({
    status: "limited",
  });
  expect(read(inside([...calls, ...arrayOf(3), 0x3e]))).toMatchObject({
    status: "malformed",
  });
});

it.each([6, 7, 8])(
  "keeps the MTASC 1.14 method calls in [Tap.mark(7), Tap.mark(8)] in SWF %i",
  (version) => {
    const names = Buffer.from("Tap\0_global\0prototype\0mark\0");
    const pool = [0x88, names.length + 2, 0, 4, 0, ...names];
    const mark = (value: number) => [
      ...push(...num(value), ...num(1), 8, 0),
      0x1c,
      ...push(8, 3),
      0x52,
    ];
    const body = [...mark(8), ...mark(7), ...arrayOf(2), 0x3e];
    const fn = [0x8e, 8, 0, 0, 0, 0, 2, 0x29, 0, body.length, 0, ...body];
    expect(
      read([...pool, ...push(...word("sample")), ...fn, 0x3c], version),
    ).toEqual({
      status: "inferred",
      source: [
        "var sample = function() {",
        '  var element2 = (Tap)["mark"](8);',
        '  var element1 = (Tap)["mark"](7);',
        "  return [element1, element2];",
        "};",
      ].join("\n"),
    });
  },
);

const withSlots = (body: number[]) => [
  0x8e,
  9,
  0,
  102,
  0,
  0,
  0,
  3,
  0,
  0,
  body.length,
  0,
  ...body,
];
const firstCall = [...call("first"), 0x87, 1, 0, 1, 0x17];
const saved = (slot: number) => push(4, slot);

it.each([6, 7, 8])(
  "reads an array of saved results after recompilation in SWF %i",
  (version) => {
    const body = [
      ...firstCall,
      ...call("second"),
      0x87,
      1,
      0,
      2,
      0x17,
      ...push(4, 1, ...num(5), 4, 2, 4, 1),
      ...arrayOf(4),
      0x3e,
    ];
    expect(read(withSlots(body), version)).toEqual({
      status: "inferred",
      source: [
        "var f = function() {",
        "  var register1 = first();",
        "  var register2 = second();",
        "  return [register1, register2, 5, register1];",
        "};",
      ].join("\n"),
    });
  },
);

it("keeps a saved array separate from its literal arguments", () => {
  const body = [
    ...firstCall,
    ...push(...word(","), ...num(1), 4, 1),
    ...arrayOf(1),
    ...push(...word("join")),
    0x52,
    0x26,
  ];
  expect(read(withSlots(body))).toMatchObject({
    source: expect.stringContaining('trace(([register1])["join"](","));'),
  });
});

it("does not treat an array of register reads as a constant", () => {
  const value = [...saved(1), ...arrayOf(1)];
  for (const body of [
    [...call("other"), ...saved(1), ...arrayOf(2), 0x26],
    [...saved(1), ...call("other"), ...arrayOf(2), 0x26],
    [...value, ...push(...num(1), ...word("other")), 0x3d, 0x26],
    [...value, ...arrayOf(1), 0x26],
    [...push(...word("key")), ...saved(1), ...push(...num(1)), 0x43, 0x26],
    [...saved(2), ...arrayOf(1), 0x26],
  ])
    expect(read(withSlots([...firstCall, ...body]))).toMatchObject({
      status: "unsupported",
    });
  expect(read([...firstCall, ...value, 0x26])).toMatchObject({
    status: "unsupported",
  });
});
