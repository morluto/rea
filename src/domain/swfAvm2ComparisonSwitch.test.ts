import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: ["", "fare"],
  names: [null],
  qualifiedNames: new Set<number>(),
};
const infer = (code: number[], maxStack = 2, budget = new Budget(4096)) =>
  inferAvm2(Buffer.from(code), pools, budget, {
    locals: 3,
    maxStack,
    scopeLimit: 0,
    parameterNames: ["n"],
  });
const jump = (n: number, op = 0x10) => [
  op,
  n & 255,
  (n >> 8) & 255,
  (n >> 16) & 255,
];
const fare = [
  0x24,
  1,
  0xd6,
  ...jump(24),
  0x09,
  0x24,
  2,
  0xd6,
  ...jump(34),
  0x09,
  0x24,
  4,
  0xd6,
  ...jump(26),
  0x09,
  0x24,
  7,
  0xd6,
  ...jump(18),
  0x24,
  10,
  0xd1,
  ...jump(-31, 0x19),
  0x24,
  80,
  0xd1,
  ...jump(-30, 0x19),
  ...jump(-26),
  0xd2,
  0x48,
];
const expected = [
  "var local2 = 1;",
  "switch (n) {",
  "  case 10:",
  "    local2 = 2;",
  "    break;",
  "  case 80:",
  "    local2 = 4;",
  "    break;",
  "  default:",
  "    local2 = 7;",
  "    break;",
  "}",
  "return local2;",
].join("\n");

it("follows strict comparisons after the cases and resumes at the shared exit", () => {
  expect(infer(fare)).toEqual({ status: "inferred", source: expected });
});

it("keeps negative labels signed", () => {
  expect(infer(fare.with(32, 255))).toEqual({
    status: "inferred",
    source: expected.replace("case 10:", "case -1:"),
  });
});

it("charges the body and checks the two comparison operands", () => {
  const budget = new Budget(4096);
  expect(infer(fare, 2, budget).status).toBe("inferred");
  expect(infer(fare, 2, new Budget(budget.used - 1)).status).toBe("limited");
  expect(infer(fare, 1).status).toBe("malformed");
});

it.each([
  [33, 0xd0],
  [40, 0xd2],
  [34, 0x13],
  [41, 0x11],
  [35, 226],
  [42, 225],
  [46, 229],
  [39, 10],
  [7, 0x02],
  [15, 0x02],
  [23, 0x02],
  [12, 33],
  [20, 25],
  [28, 17],
  [27, 0x02],
  [8, 0x29],
  [10, 0x02],
])("declines unproven dispatch after changing byte %i", (at, value) => {
  expect(infer(fare.with(at, value)).status).not.toBe("inferred");
});

it("keeps the shared exit inside an enclosing loop", () => {
  const body = fare.slice(3, -2);
  const code = [
    ...fare.slice(0, 3),
    ...jump(body.length + 1),
    0x09,
    ...body,
    0xd1,
    ...jump(-body.length - 6, 0x11),
    0xd2,
    0x48,
  ];
  const lines = expected.split("\n");
  expect(infer(code)).toEqual({
    status: "inferred",
    source: [
      lines[0],
      "while (n) {",
      ...lines.slice(1, -1).map((line) => "  " + line),
      "}",
      lines.at(-1),
    ].join("\n"),
  });
});

it("preserves fallthrough into a case with another label", () => {
  const code = [
    ...fare.slice(0, 3),
    ...jump(20),
    0x09,
    0x24,
    2,
    0xd6,
    0x09,
    0x24,
    4,
    0xd6,
    ...jump(26),
    0x09,
    0x24,
    7,
    0xd6,
    ...jump(18),
    0x24,
    10,
    0xd1,
    ...jump(-27, 0x19),
    ...fare.slice(38),
  ];
  expect(infer(code)).toEqual({
    status: "inferred",
    source: expected.replace("    break;\n", ""),
  });
});

it("validates debug records before and after the comparisons", () => {
  const code = [
    ...fare.slice(0, 3),
    ...jump(26),
    0x09,
    0x24,
    2,
    0xd6,
    ...jump(40),
    0x09,
    0x24,
    4,
    0xd6,
    ...jump(32),
    0x09,
    0x24,
    7,
    0xd6,
    ...jump(24),
    0xf0,
    1,
    0x24,
    10,
    0xd1,
    ...jump(-33, 0x19),
    0xf1,
    1,
    0x24,
    80,
    0xd1,
    ...jump(-34, 0x19),
    ...jump(-30),
    0xf0,
    2,
    0xd2,
    0x48,
  ];
  expect(infer(code)).toEqual({ status: "inferred", source: expected });
  const leadingDebug = code.with(4, 24);
  expect(infer(leadingDebug)).toEqual({ status: "inferred", source: expected });
  expect(infer(leadingDebug.with(31, 0xf1))).toEqual({
    status: "inferred",
    source: expected,
  });
  expect(
    infer(leadingDebug.with(31, 0xf1).with(32, pools.strings.length)).status,
  ).toBe("malformed");
  expect(infer(code.with(41, pools.strings.length)).status).toBe("malformed");
  expect(infer(code.with(31, 0x26)).status).toBe("unsupported");
  expect(infer(code.with(53, 0x26)).status).toBe("unsupported");
});

it("keeps a loop with one backward comparison as a loop", () => {
  const code = [
    ...jump(4),
    0x09,
    0x24,
    2,
    0xd6,
    0x24,
    3,
    0xd1,
    ...jump(-11, 0x19),
    0x47,
  ];
  expect(infer([...fare.slice(0, 3), ...code])).toEqual({
    status: "inferred",
    source: "var local2 = 1;\nwhile ((3 === n)) {\n  local2 = 2;\n}",
  });
});
