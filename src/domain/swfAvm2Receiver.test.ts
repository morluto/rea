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
