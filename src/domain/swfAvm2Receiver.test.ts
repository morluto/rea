import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: [""],
  names: [null, "load", "count", "Shared", "receiver4"],
  qualifiedNames: new Set<number>(),
};
const infer = (
  code: readonly number[],
  param = "x",
  budget = 2048,
  maxStack = 3,
) =>
  inferAvm2(Buffer.from(code), pools, new Budget(budget), {
    locals: 3,
    maxStack,
    scopeLimit: 1,
    parameterNames: [param],
  });
const increment = [0xd0, 0x46, 1, 0, 0x2a, 0x66, 2, 0xc0, 0x68, 2, 0x47];

it("reads and writes through a single call receiver", () => {
  expect(infer(increment)).toEqual({
    status: "inferred",
    source:
      "var receiver4 = (this).load();\n(receiver4).count = int(int((receiver4).count) + 1);",
  });
});
it("keeps the receiver separate from the old value returned by a getter", () => {
  expect(
    infer([
      0x60, 3, 0x2a, 0x66, 2, 0x2a, 0x73, 0xd6, 0xc0, 0x68, 2, 0xd2, 0x48,
    ]),
  ).toEqual({
    status: "inferred",
    source: [
      "var receiver2 = Shared;",
      "var saved5 = (receiver2).count;",
      "var local2 = int(saved5);",
      "(receiver2).count = int(int(saved5) + 1);",
      "return local2;",
    ].join("\n"),
  });
});
it("binds the receiver in the branch that evaluates it", () => {
  expect(infer([0xd1, 0x12, 10, 0, 0, ...increment])).toEqual({
    status: "inferred",
    source:
      "if (x) {\n  var receiver9 = (this).load();\n  (receiver9).count = int(int((receiver9).count) + 1);\n}",
  });
});
it("keeps the lookup in the loop body", () => {
  expect(
    infer([
      0x10, 9, 0, 0, 0x09, 0x60, 3, 0x2a, 0x66, 2, 0xc1, 0x68, 2, 0xd1, 0x11,
      0xf2, 0xff, 0xff, 0x47,
    ]),
  ).toEqual({
    status: "inferred",
    source:
      "while (x) {\n  var receiver7 = Shared;\n  (receiver7).count = int(int((receiver7).count) - 1);\n}",
  });
});
it("charges the binding and checks the temporary and operand stack", () => {
  expect(infer(increment, "receiver4")).toMatchObject({
    status: "unsupported",
    offset: 4,
  });
  expect(infer(increment, "x", 40)).toMatchObject({
    status: "limited",
    offset: 4,
  });
  expect(infer(increment, "x", 2048, 1)).toMatchObject({
    status: "malformed",
    offset: 4,
  });
  expect(infer([0x60, 3, 0x2a, 0x66, 0x80])).toMatchObject({
    status: "malformed",
  });
  expect(infer([0x2a, 0x66, 2])).toMatchObject({
    status: "malformed",
    offset: 0,
  });
});
it.each([
  [0xd1, ...increment],
  [0x5e, 2, 0x2a, 0x66, 2, 0x68, 2, 0x47],
  [...increment.slice(0, -1), 0x60, 4, 0x48],
])(
  "declines a pending operand, unresolved scope or later name collision %#",
  (...code) => {
    expect(infer(code)).toMatchObject({ status: "unsupported" });
  },
);

const compare = [0xd0, 0x46, 1, 0, 0x2a, 0x66, 2, 0xac];
it.each([0, 1])(
  "repeats a receiver lookup when the loop jumps to byte %s",
  (target) => {
    const code = [
      0x09,
      ...compare,
      0x12,
      6,
      0,
      0,
      0xd1,
      0x29,
      0x10,
      0xed + target,
      0xff,
      0xff,
      0x47,
    ];
    expect(infer(code)).toEqual({
      status: "inferred",
      source: [
        "while (true) {",
        "  var receiver5 = (this).load();",
        "  if (!((receiver5 === (receiver5).count))) { break; }",
        "  void (x);",
        "}",
      ].join("\n"),
    });
  },
);
it("retains setup before a conditional loop test and reevaluates the call inside it", () => {
  const ternary = [0x12, 5, 0, 0, 0x26, 0x10, 1, 0, 0, 0x27];
  const code = [
    0xd1,
    0x29,
    0x09,
    ...compare,
    ...ternary,
    0x12,
    6,
    0,
    0,
    0xd1,
    0x29,
    0x10,
    0xe3,
    0xff,
    0xff,
    0x47,
  ];
  expect(infer(code)).toEqual({
    status: "inferred",
    source: [
      "void (x);",
      "while (true) {",
      "  var receiver7 = (this).load();",
      "  if (!(((receiver7 === (receiver7).count) ? true : false))) { break; }",
      "  void (x);",
      "}",
    ].join("\n"),
  });
});
it("keeps an ordinary one-shot test outside its conditional body", () => {
  expect(infer([...compare, 0x12, 2, 0, 0, 0xd1, 0x29, 0x47])).toEqual({
    status: "inferred",
    source:
      "var receiver4 = (this).load();\nif ((receiver4 === (receiver4).count)) {\n  void (x);\n}",
  });
});
it("does not hoist a declaration out of a trailing test", () => {
  const code = [
    0x10,
    3,
    0,
    0,
    0x09,
    0xd1,
    0x29,
    ...compare,
    0x11,
    0xf1,
    0xff,
    0xff,
    0x47,
  ];
  expect(infer(code)).toMatchObject({ status: "unsupported" });
});

const initialize = (
  middle: number[],
  tail = [0xd1, 0x68, 2],
  receiver = [0x60, 3],
) => {
  const arm = [...receiver, 0x24, 1, 0xd5, ...middle, ...tail];
  return [0xd1, 0x12, arm.length, 0, 0, ...arm, 0x47];
};
const setup = [0xd1, 0x12, 2, 0, 0, 0xc2, 1];
it("captures a lexical receiver while a field value is initialized under a guard", () => {
  expect(infer(initialize(setup))).toEqual({
    status: "inferred",
    source: [
      "if (x) {",
      "  var receiver9 = Shared;",
      "  x = 1;",
      "  if (x) {",
      "    x = int(int(x) + 1);",
      "  }",
      "  (receiver9).count = x;",
      "}",
    ].join("\n"),
  });
});
it("preserves the receiver across both arms of a conditional initializer", () => {
  const body = [0xd1, 0x12, 6, 0, 0, 0xc2, 1, 0x10, 2, 0, 0, 0xc3, 1];
  const result = infer(initialize(body, [0x62, 1, 0x68, 2]));
  expect(result).toMatchObject({
    status: "inferred",
    source: expect.stringContaining("} else {"),
  });
  expect(result).toMatchObject({
    source: expect.stringContaining("  (receiver9).count = x;"),
  });
});
it("counts the captured receiver against the declared operand stack", () => {
  const code = initialize([0xd1, 0xd1, 0x68, 2]);
  expect(infer(code, "x", 2048, 2)).toMatchObject({ status: "malformed" });
  expect(infer(code, "x", 2048, 3)).toMatchObject({ status: "inferred" });
  expect(infer(code, "receiver9")).toMatchObject({ status: "unsupported" });
  expect(infer(code, "x", 28)).toMatchObject({ status: "limited" });
});
it.each([
  initialize([], []),
  initialize([], [0xd0, 0x68, 2]),
  initialize([], [0xd1, 0x61, 2]),
  initialize([], [0xd1, 0x68, 2, 0x02]),
  initialize([], undefined, [0xd0, 0x46, 1, 0]),
  initialize([0xd1, 0x12, 3, 0, 0]),
  initialize([0xd1, 0x12, 1, 0, 0, 0x47]),
  initialize([0xd1, 0x12, 3, 0, 0, 0xd1, 0x68, 2], []),
])("refuses an unverified initializer receiver or exit %#", (...code) => {
  expect(infer(code)?.status).not.toBe("inferred");
});
