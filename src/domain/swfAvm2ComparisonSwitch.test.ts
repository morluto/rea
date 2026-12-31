import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0, -100003, 4096],
  unsigned: [0, 4294967295, 4096],
  doubles: [NaN, 1.25, -0, NaN, Infinity, 80],
  strings: ["", "fare", 'A\n"\u2028', "10", "fare"],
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

it("keeps the signed short and integer pool value on their own labels", () => {
  const code = [
    ...fare.slice(0, 11),
    ...jump(38),
    ...fare.slice(15, 19),
    ...jump(30),
    ...fare.slice(23, 27),
    ...jump(22),
    0x25,
    0xff,
    0xfe,
    0xff,
    0xff,
    0x0f,
    0xd1,
    ...jump(-35, 0x19),
    0x2d,
    1,
    0xd1,
    ...jump(-34, 0x19),
    ...jump(-30),
    0xd2,
    0x48,
  ];
  expect(infer(code)).toEqual({
    status: "inferred",
    source: expected
      .replace("case 10:", "case -129:")
      .replace("case 80:", "case -100003:"),
  });
});

it.each([
  [0x2e, 1, "4294967295"],
  [0x2f, 1, "1.25"],
  [0x2f, 2, "-0"],
] as const)("formats a numeric case label %#", (op, index, label) => {
  expect(infer(fare.with(31, op).with(32, index))).toEqual({
    status: "inferred",
    source: expected.replace("case 10:", "case " + label + ":"),
  });
});

it.each([0x2d, 0x2e, 0x2f])(
  "checks both ends of a numeric pool for opcode %i",
  (op) => {
    for (const index of [0, 7])
      expect(infer(fare.with(31, op).with(32, index)).status).toBe("malformed");
  },
);

it("rejects non-finite and repeated numeric cases across encodings", () => {
  for (const index of [3, 4, 5])
    expect(infer(fare.with(31, 0x2f).with(32, index)).status).not.toBe(
      "inferred",
    );
  expect(infer(fare.with(31, 0x2f).with(32, 2).with(39, 0)).status).not.toBe(
    "inferred",
  );
  expect(
    infer(fare.with(31, 0x2d).with(32, 2).with(38, 0x2e).with(39, 2)).status,
  ).not.toBe("inferred");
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

const labels = fare.with(31, 0x2c).with(32, 1).with(38, 0x2c).with(39, 2);

it("uses escaped pool strings as case labels", () => {
  expect(infer(labels)).toEqual({
    status: "inferred",
    source: expected
      .replace("case 10:", 'case "fare":')
      .replace("case 80:", 'case "A\\n\\"\\u2028":'),
  });
});

it("distinguishes a number from a string with the same digits", () => {
  expect(infer(fare.with(38, 0x2c).with(39, 3))).toEqual({
    status: "inferred",
    source: expected.replace("case 80:", 'case "10":'),
  });
});

it("checks for duplicate string values across different pool entries", () => {
  expect(infer(labels.with(39, 4)).status).not.toBe("inferred");
});

it.each([0, 5])("rejects an invalid case string index %i", (index) => {
  expect(infer(labels.with(39, index)).status).toBe("malformed");
});

it("charges escaped case labels to the shared budget", () => {
  const budget = new Budget(4096);
  expect(infer(labels, 2, budget).status).toBe("inferred");
  expect(infer(labels, 2, new Budget(budget.used - 1)).status).toBe("limited");
});

it.each([
  [4096, "inferred"],
  [4097, "limited"],
] as const)("caps a comparison table with %i cases", (count, status) => {
  const strings = Array.from({ length: count + 1 }, (_, i) => String(i));
  const table: number[] = [];
  const bodySize = count + 1 + 4;
  for (let i = 1; i <= count; i++) {
    const id = i < 128 ? [i] : [(i & 127) | 128, i >> 7];
    table.push(0x2c, ...id, 0xd1);
    table.push(...jump(i - 1 - bodySize - table.length - 4, 0x19));
  }
  table.push(...jump(count - bodySize - table.length - 4));
  const code = [
    ...jump(bodySize),
    ...Array<number>(count + 1).fill(0x09),
    ...jump(table.length),
    ...table,
    0x47,
  ];
  expect(
    inferAvm2(
      Buffer.from(code),
      { ...pools, strings },
      new Budget(1024 * 1024),
      {
        locals: 2,
        maxStack: 2,
        scopeLimit: 0,
        parameterNames: ["n"],
      },
    ).status,
  ).toBe(status);
});

const pairedCases = (before: number[], after: number[]) => [
  ...fare.slice(0, 3),
  ...jump(17 + before.length),
  0x09,
  0x09,
  0x24,
  2,
  0xd6,
  ...jump(29 + before.length + after.length),
  0x09,
  0x24,
  4,
  0xd6,
  ...jump(21 + before.length + after.length),
  ...before,
  0x24,
  50,
  0xd1,
  ...jump(-24 - before.length, 0x19),
  0x24,
  60,
  0xd1,
  ...jump(-30 - before.length, 0x19),
  0x24,
  70,
  0xd1,
  ...jump(-29 - before.length, 0x19),
  ...after,
  0xd2,
  0x48,
];
const paired = pairedCases([], []);
const withoutDefault = [
  "var local2 = 1;",
  "switch (n) {",
  "  case 50:",
  "  case 60:",
  "    local2 = 2;",
  "    break;",
  "  case 70:",
  "    local2 = 4;",
  "    break;",
  "}",
  "return local2;",
].join("\n");

it("keeps adjacent cases when a missed comparison falls through to the exit", () => {
  expect(infer(paired)).toEqual({ status: "inferred", source: withoutDefault });
});

it("accepts debug records on either side of a table without a default", () => {
  const code = pairedCases([0xf0, 1], [0xf1, 1]);
  for (const target of [17, 19])
    expect(infer(code.with(4, target))).toEqual({
      status: "inferred",
      source: withoutDefault,
    });
  expect(infer(code.with(48, pools.strings.length)).status).toBe("malformed");
  expect(infer(code.with(47, 0x26)).status).toBe("unsupported");
});

it("leaves a literal after the comparisons for the next statement", () => {
  expect(infer([...paired.slice(0, -2), 0x24, 9, 0x48])).toEqual({
    status: "inferred",
    source: withoutDefault.replace("return local2;", "return 9;"),
  });
});

it.each([
  [13, 28],
  [13, 30],
  [20, 0x02],
  [21, 20],
  [21, 22],
  [35, 225],
  [41, 0x14],
])(
  "requires a shared exit after the last comparison (byte %i)",
  (at, value) => {
    expect(infer(paired.with(at, value)).status).not.toBe("inferred");
  },
);
