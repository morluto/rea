import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: ["", "key"],
  names: [null, "String", "model.Item", "getType", null, "int"],
  qualifiedNames: new Set([2]),
};
const infer = (code: readonly number[], name = "x", budget = 4096) =>
  inferAvm2(Buffer.from([...code, 0x48]), pools, new Budget(budget), {
    maxStack: 3,
    locals: 3,
    scopeLimit: 0,
    parameterNames: [name, "y"],
  });
it.each([
  [[0xd1, 0x74], "uint(x)"],
  [[0xd1, 0x75], "Number(x)"],
  [[0xd1, 0x76], "Boolean(x)"],
  [[0xd1, 0x90], "-(x)"],
  [[0x24, 0xff, 0x90], "-(-1)"],
  [[0xd1, 0x95], "typeof (x)"],
  [[0xd1, 0x97], "~(x)"],
  [[0xd1, 0xb2, 1], "(x is String)"],
  [[0xd1, 0x86, 2], "(x as model.Item)"],
  [[0xd1, 0x60, 1, 0xb3], "(x is String)"],
  [[0xd1, 0x60, 2, 0x87], "(x as model.Item)"],
  [[0xd1, 0xd2, 0x87], "AVM2.astypelate(x, y)"],
  [[0xd2, 0xd1, 0xb3], "AVM2.istypelate(y, x)"],
  [[0xd1, 0x62, 2, 0x82, 0xb3], "AVM2.istypelate(x, y)"],
  [[0xd0, 0x46, 3, 0, 0xd2, 0x87], "AVM2.astypelate((this).getType(), y)"],
  [[0xd1, 0x60, 2, 0xb1], "(x instanceof model.Item)"],
  [[0x2c, 1, 0xd1, 0xb4], '("key" in x)'],
  [[0xd1, 0xd2, 0xa0, 0x97], "~((x + y))"],
  [[0xd0, 0x46, 3, 0, 0x60, 2, 0xb3], "((this).getType() is model.Item)"],
] as const)("preserves operands for %j", (code, expected) => {
  expect(infer(code)).toEqual({
    status: "inferred",
    source: `return ${expected};`,
  });
});
it.each([
  [[0xd1, 0x75], "Number"],
  [[0xd1, 0x76], "Boolean"],
  [[0xd1, 0x74], "uint"],
  [[0xd1, 0xb2, 1], "String"],
  [[0xd1, 0x86, 2], "model"],
  [[0xd1, 0xd2, 0xc5], "AVM2"],
  [[0xd1, 0xd2, 0xc6], "AVM2"],
  [[0xd1, 0xd2, 0xc7], "AVM2"],
  [[0xd1, 0xd2, 0x87], "AVM2"],
  [[0xd1, 0xd2, 0xb3], "AVM2"],
] as const)("rejects a shadowed identifier in %j", (code, name) => {
  expect(infer(code, name)).toMatchObject({ status: "unsupported" });
});
it.each([
  [[0x90], "malformed", 0],
  [[0x75], "malformed", 0],
  [[0xd1, 0xb2, 0], "malformed", 1],
  [[0xd1, 0x86, 99], "malformed", 1],
  [[0xd1, 0xb2, 4], "unsupported", 1],
  [[0xd1, 0x5d, 1, 0xb3], "unsupported", 3],
  [[0xd1, 0xd2, 0x73, 0x87], "unsupported", 3],
  [[0xd2, 0x87], "malformed", 1],
  [[0xd2, 0xb3], "malformed", 1],
  [[0xd1, 0x2c, 1, 0xb3], "unsupported", 3],
  [[0x60, 1, 0xb3], "malformed", 2],
  [[0x5d, 1, 0x97], "unsupported", 2],
] as const)(
  "rejects unresolvable or missing operands for %j",
  (code, status, offset) => {
    expect(infer(code)).toEqual({ status, offset });
  },
);
it("charges reconstructed type names against the display budget", () => {
  expect(infer([0xd1, 0xb2, 2], "x", 10)).toEqual({
    status: "limited",
    offset: 1,
  });
});

it.each([
  [[0xd1, 0xb2, 5], "return (x is int);"],
  [[0xd1, 0x60, 5, 0xb3], "return (x is int);"],
  [[0xd1, 0x5d, 1, 0x66, 1, 0xb3], "return (x is String);"],
  [[0xd1, 0x5d, 2, 0x66, 2, 0x87], "return (x as model.Item);"],
  [[0xd1, 0x5e, 5, 0x66, 5, 0xb3], "return (x is int);"],
] as const)("recognizes named type lookup in %j", (code, source) => {
  expect(infer(code)).toEqual({ status: "inferred", source });
});
it("keeps a typeof result through nullable string coercion without a helper", () => {
  expect(infer([0xd1, 0x95, 0x85], "AVM2")).toEqual({
    status: "inferred",
    source: "return typeof (AVM2);",
  });
});
it.each([
  [0xd1, 0xd2, 0x66, 1, 0xb3],
  [0xd1, 0x5d, 2, 0x66, 1, 0xb3],
  [0xd1, 0x66, 5],
  [0x5d, 5, 0xd1, 0x61, 5],
])("keeps ordinary member and assignment rules in case %#", (...code) => {
  expect(infer(code)).toMatchObject({ status: "unsupported" });
});
it("does not allow the int keyword as a parameter", () => {
  expect(infer([0xd1], "int")).toEqual({ status: "unsupported", offset: 0 });
});

it("can use a type saved in an initialized local without evaluating it twice", () => {
  const code = Buffer.from([0xd0, 0x46, 3, 0, 0xd7, 0xd1, 0xd3, 0xb3, 0x48]);
  expect(
    inferAvm2(code, pools, new Budget(4096), {
      locals: 4,
      parameterNames: ["value"],
      scopeLimit: 0,
      maxStack: 2,
    }),
  ).toEqual({
    status: "inferred",
    source:
      "var local3 = (this).getType();\nreturn AVM2.istypelate(value, local3);",
  });
});
it("never guesses a type from an uninitialized local", () => {
  const code = Buffer.from([0xd1, 0xd2, 0x87, 0x48]);
  expect(
    inferAvm2(code, pools, new Budget(4096), {
      locals: 3,
      parameterNames: ["value"],
      scopeLimit: 0,
      maxStack: 2,
    }),
  ).toEqual({ status: "unsupported", offset: 1 });
});
