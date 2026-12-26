import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: [""],
  names: [
    null,
    "local3",
    "run",
    "local4.Widget",
    "undefined",
    "NaN",
    "Infinity",
  ],
  qualifiedNames: new Set([3]),
};
const infer = (
  code: readonly number[],
  parameters = ["x", "y"],
  locals = 6,
  budget = 4096,
) =>
  inferAvm2(Buffer.from(code), pools, new Budget(budget), {
    maxStack: 3,
    locals,
    scopeLimit: 0,
    parameterNames: parameters,
  });

it.each([
  [
    [0xd1, 0xd2, 0xc5, 0x73, 0xd7, 0xc2, 3, 0xd3, 0x48],
    "var local3 = int(AVM2.add_i(x, y));\nlocal3 = int(int(local3) + 1);\nreturn local3;",
  ],
  [[0x26, 0x63, 5, 0x62, 5, 0x48], "var local5 = true;\nreturn local5;"],
  [
    [0x26, 0xd7, 0x27, 0x63, 3, 0x62, 3, 0x48],
    "var local3 = true;\nlocal3 = false;\nreturn local3;",
  ],
  [
    [0xd0, 0x46, 2, 0, 0xd7, 0xd3, 0xd3, 0xa0, 0x48],
    "var local3 = (this).run();\nreturn (local3 + local3);",
  ],
  [
    [0xd1, 0xd6, 0xc3, 2, 0xd2, 0x48],
    "y = x;\ny = int(int(y) - 1);\nreturn y;",
  ],
  [
    [0x26, 0xd7, 0xd1, 0x12, 2, 0, 0, 0x27, 0xd7, 0xd3, 0x48],
    "var local3 = true;\nif (x) {\n  local3 = false;\n}\nreturn local3;",
  ],
  [
    [0xd1, 0xd7, 0xd3, 0x66, 1, 0x48],
    "var local3 = x;\nreturn (local3).local3;",
  ],
] as const)("keeps the declaration and later writes in %j", (code, source) => {
  expect(infer(code)).toEqual({ status: "inferred", source });
});
it.each([
  [[0xd1, 0xd4, 0x47], "unsupported", 1],
  [[0xc2, 0, 0x47], "unsupported", 0],
  [[0xc3, 3, 0x47], "unsupported", 0],
  [[0x63, 3, 0x47], "malformed", 0],
  [[0xd1, 0x63, 6, 0x47], "malformed", 1],
  [[0xc2, 6, 0x47], "malformed", 0],
  [[0xd1, 0xd2, 0xd7, 0x48], "unsupported", 2],
  [[0xd2, 0xc2, 1, 0x48], "unsupported", 1],
  [[0x5d, 1, 0xd7, 0x47], "unsupported", 2],
  [[0xd1, 0x12, 2, 0, 0, 0x26, 0xd7, 0xd3, 0x48], "unsupported", 6],
  [[0x60, 1, 0xd7, 0xd3, 0x48], "unsupported", 2],
  [[0xd1, 0xd7, 0x60, 1, 0x48], "unsupported", 2],
  [[0x60, 3, 0x63, 4, 0x47], "unsupported", 2],
  [[0xd1, 0x63, 4, 0x60, 3, 0x48], "unsupported", 3],
] as const)(
  "refuses to guess about invalid or ambiguous stores in %j",
  (code, status, offset) => {
    expect(infer(code)).toEqual({ status, offset });
  },
);
it("never shadows a parameter with a generated local", () => {
  expect(infer([0xd1, 0xd7, 0xd3, 0x48], ["local3"])).toEqual({
    status: "unsupported",
    offset: 1,
  });
});
it("keeps sparse registers bounded by the code that uses them", () => {
  const index = [0xfe, 0xff, 0xff, 0xff, 3];
  expect(
    infer([0x26, 0x63, ...index, 0x62, ...index, 0x48], [], 0x3fffffff),
  ).toEqual({
    status: "inferred",
    source: "var local1073741822 = true;\nreturn local1073741822;",
  });
});
it("charges a generated declaration before publishing it", () => {
  expect(infer([0xd1, 0xd7, 0x47], ["x"], 4, 8)).toEqual({
    status: "limited",
    offset: 1,
  });
});

it.each([
  [4, "undefined"],
  [5, "NaN"],
  [6, "Infinity"],
] as const)("reads global constant %i without binding it", (id, name) => {
  expect(infer([0x60, id, 0x48], [])).toEqual({
    status: "inferred",
    source: `return ${name};`,
  });
  expect(infer([0x5d, id, 0x66, id, 0x48], [])).toEqual({
    status: "inferred",
    source: `return ${name};`,
  });
  expect(infer([0xd1, 0x48], [name])).toMatchObject({ status: "unsupported" });
});
it("declines an integer helper shadowed by a parameter", () => {
  expect(infer([0xd1, 0xd1, 0xc5, 0x48], ["AVM2"])).toEqual({
    status: "unsupported",
    offset: 2,
  });
});

it("keeps an assignment result loaded before its temporary is killed", () => {
  expect(
    infer([0xd1, 0x24, 2, 0xa0, 0x2a, 0xd7, 0x82, 0xd5, 0xd3, 0x08, 3, 0x48]),
  ).toEqual({
    status: "inferred",
    source: "var local3 = (x + 2);\nx = local3;\nreturn local3;",
  });
});

it("computes a receiver once and retires both property temporaries", () => {
  expect(
    infer([
      0xd1, 0x46, 2, 0, 0x2a, 0xd7, 0x66, 1, 0x91, 0x63, 4, 0xd3, 0x62, 4, 0x61,
      1, 0x08, 4, 0x08, 3, 0x47,
    ]),
  ).toEqual({
    status: "inferred",
    source:
      "var local3 = (x).run();\nvar local4 = (Number((local3).local3) + 1);\n(local3).local3 = local4;",
  });
});

it("keeps a previously loaded value across a kill with a wide operand", () => {
  expect(infer([0xd1, 0xd7, 0xd3, 0x08, 0x83, 0, 0x48])).toEqual({
    status: "inferred",
    source: "var local3 = x;\nreturn local3;",
  });
});

it.each([
  [[0xd1, 0xd7, 0x08, 3, 0xd3, 0x48], "unsupported", 4],
  [[0xd1, 0xd7, 0x08, 3, 0x08, 3, 0x47], "unsupported", 4],
  [[0xd1, 0xd7, 0x08, 3, 0x26, 0xd7, 0x47], "unsupported", 5],
  [[0xd1, 0xd7, 0xd2, 0x12, 2, 0, 0, 0x08, 3, 0x47], "unsupported", 7],
  [[0x08, 0, 0x47], "unsupported", 0],
  [[0x08, 2, 0x47], "unsupported", 0],
  [[0x08, 3, 0x47], "unsupported", 0],
  [[0x08, 6, 0x47], "malformed", 0],
  [[0x08, 0x80], "malformed", 2],
  [[0xd1, 0x2a, 0xd6, 0x66, 1, 0x48], "unsupported", 1],
  [[0xd1, 0x2a, 0x75, 0xd7, 0x66, 1, 0x48], "unsupported", 1],
] as const)(
  "declines an invalid or ambiguous temporary lifetime %#",
  (code, status, offset) => {
    expect(infer(code)).toEqual({ status, offset });
  },
);

it.each([
  [
    [
      0xd1, 0xd7, 0x09, 0xd3, 0x08, 3, 0x12, 4, 0, 0, 0x10, 0xf4, 0xff, 0xff,
      0x47,
    ],
    4,
  ],
  [[0xd1, 0xd7, 0xd3, 0x08, 3, 0x12, 4, 0, 0, 0x10, 0xf5, 0xff, 0xff, 0x47], 3],
] as const)(
  "declines a loop test that clears its own register %#",
  (code, offset) => {
    expect(infer(code)).toEqual({ status: "unsupported", offset });
  },
);

it("allows a loop after the temporary has been cleared", () => {
  expect(
    infer([
      0xd1, 0xd7, 0x08, 3, 0x09, 0xd2, 0x12, 4, 0, 0, 0x10, 0xf6, 0xff, 0xff,
      0x47,
    ]),
  ).toEqual({
    status: "inferred",
    source: "var local3 = x;\nwhile (y) {}",
  });
});
