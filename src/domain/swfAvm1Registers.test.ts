import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const read = (index: number) => [0x96, 2, 0, 4, index];
const literal = (word: string) => [
  0x96,
  word.length + 2,
  0,
  0,
  ...Buffer.from(word),
  0,
];
const fn = (
  count: number,
  flags: number,
  args: readonly (readonly [number, string])[],
  body: number[],
  name = "f",
) => {
  const header = [
    ...Buffer.from(name),
    0,
    args.length,
    0,
    count,
    flags & 255,
    flags >> 8,
    ...args.flatMap(([slot, param]) => [slot, ...Buffer.from(param), 0]),
    body.length,
    0,
  ];
  return [0x8e, header.length, 0, ...header, ...body];
};
const infer = (code: number[]) =>
  inferAvm1(Buffer.from([...code, 0]), 7, new Budget(8192));

it("reads parameters from their assigned registers and from the activation object", () => {
  const body = [...read(3), ...literal("y"), 0x1c, 0x47, 0x3e];
  expect(
    infer(
      fn(
        3,
        0x41,
        [
          [3, "x"],
          [0, "y"],
        ],
        body,
      ),
    ),
  ).toEqual({
    status: "inferred",
    source: "var f = function(x, y) {\n  return (x + y);\n};",
  });
});

it("numbers preloads in player order and skips absent ones", () => {
  const body = [
    ...read(1),
    ...literal("label"),
    0x4e,
    0x26,
    ...read(2),
    0x26,
    ...read(3),
    0x26,
    ...read(4),
    0x26,
    ...read(5),
    0x26,
  ];
  expect(infer(fn(5, 0x1c5, [], body))).toEqual({
    status: "inferred",
    source:
      'var f = function() {\n  trace((this)["label"]);\n  trace(arguments);\n  trace(_root);\n  trace(_parent);\n  trace(_global);\n};',
  });
});

it("carries bindings into branches and isolates adjacent and nested function bodies", () => {
  const arm = [...read(1), 0x26];
  const branch = [...read(1), 0x9d, 2, 0, arm.length, 0, ...arm];
  const inner = fn(1, 0, [[1, "b"]], [...read(1), 0x3e], "g");
  const outer = fn(
    1,
    0x2a,
    [[1, "a"]],
    [...branch, ...inner, ...read(1), 0x3e],
  );
  expect(infer(outer)).toEqual({
    status: "inferred",
    source:
      "var f = function(a) {\n  if (!(a)) {\n    trace(a);\n  }\n  var g = function(b) {\n    return b;\n  };\n  return a;\n};",
  });
  expect(infer([...outer, ...read(1), 0x26])).toMatchObject({
    status: "unsupported",
  });
  expect(infer(fn(1, 0, [[1, "x"]], fn(1, 0, [], arm, "g")))).toMatchObject({
    status: "unsupported",
  });
});

it("labels a register argument with a stripped name by position", () => {
  expect(infer(fn(3, 0, [[3, ""]], [...read(3), 0x3e]))).toMatchObject({
    source: "var f = function(arg1) {\n  return arg1;\n};",
  });
});

it.each([
  [fn(1, 0, [[2, "x"]], []), "malformed"],
  [fn(1, 1, [[1, "x"]], []), "malformed"],
  [
    fn(
      1,
      0,
      [
        [1, "x"],
        [1, "y"],
      ],
      [],
    ),
    "malformed",
  ],
  [fn(1, 3, [], []), "malformed"],
  [fn(1, 0x41, [], []), "malformed"],
  [fn(1, 0, [[1, "x"]], [0x96, 1, 0, 4]), "malformed"],
  [fn(1, 0x200, [], []), "unsupported"],
  [fn(1, 0, [], [...read(1), 0x3e]), "unsupported"],
  [fn(1, 0, [[1, "x"]], [...literal("x"), 0x1c, 0x3e]), "unsupported"],
  [fn(1, 0, [[1, "x"]], [...literal("x"), ...read(1), 0x1d]), "unsupported"],
  [fn(1, 2, [], [...literal("this"), 0x1c, 0x3e]), "unsupported"],
  [fn(1, 4, [[0, "arguments"]], []), "unsupported"],
  [fn(1, 16, [], [...read(1), 0x3e]), "unsupported"],
  [fn(1, 0, [[1, "x"]], [...read(1), 0x87, 1, 0, 1, 0x3e]), "unsupported"],
] as const)(
  "does not infer inconsistent or untracked register state %#",
  (code, status) => {
    expect(infer([...code])).toMatchObject({ status });
  },
);

it("does not manufacture a closure over a parameter stored only in a register", () => {
  const getX = [...literal("x"), 0x1c, 0x3e];
  const outer = (nested: number[]) => infer(fn(1, 0, [[1, "x"]], nested));
  expect(outer(fn(0, 0, [], getX, "g"))).toMatchObject({
    status: "unsupported",
  });
  expect(outer(fn(0, 0, [[0, "x"]], getX, "g"))).toMatchObject({
    status: "inferred",
  });
});

it.each(["undefined", "NaN", "Infinity", "trace", "play", "stop"])(
  "declines a register parameter that shadows printed %s",
  (name) => {
    expect(infer(fn(1, 0, [[1, name]], [...read(1), 0x26]))).toMatchObject({
      status: "unsupported",
    });
  },
);

it.each([
  [0x40, "_root"],
  [0x80, "_parent"],
  [0x100, "_global"],
] as const)(
  "keeps preloaded register %i distinct from enclosing names",
  (flag, name) => {
    const inner = fn(1, flag, [], [...read(1), 0x3e], "");
    for (const slot of [0, 1])
      expect(infer(fn(1, 0, [[slot, name]], [...inner, 0x3e]))).toMatchObject({
        status: "unsupported",
      });
    expect(
      infer(
        fn(
          1,
          0,
          [],
          [...literal(name), ...literal("value"), 0x3c, ...inner, 0x3e],
        ),
      ),
    ).toMatchObject({ status: "unsupported" });
    expect(infer(fn(1, 0, [], [...inner, 0x3e]))).toMatchObject({
      source: `var f = function() {\n  return function() {\n    return ${name};\n  };\n};`,
    });
  },
);

it("refuses a named function shadowing a nested global preload", () => {
  expect(infer(fn(1, 0x100, [], [...read(1), 0x3e], "_global"))).toMatchObject({
    status: "unsupported",
  });
});

it("still reads ordinary global paths by name", () => {
  expect(
    infer([...literal("_root"), 0x1c, ...literal("score"), 0x4e, 0x26]),
  ).toMatchObject({ source: 'trace((_root)["score"]);' });
});
