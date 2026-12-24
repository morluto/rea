import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [Number.NaN],
  strings: ["", "suffix"],
  names: [null],
  qualifiedNames: new Set<number>(),
};

const infer = (code: readonly number[], parameter = "value") =>
  inferAvm2(Buffer.from([...code, 0x48]), pools, new Budget(4096), {
    maxStack: 3,
    locals: 2,
    scopeLimit: 0,
    parameterNames: [parameter],
  });

it.each([
  [0x71, "AVM2.esc_xelem(value)"],
  [0x72, "AVM2.esc_xattr(value)"],
  [0x78, "AVM2.checkfilter(value)"],
] as const)("reads the E4X operation %# on one value", (opcode, expression) => {
  expect(infer([0xd1, opcode])).toEqual({
    status: "inferred",
    source: `return ${expression};`,
  });
});

it("keeps the escaped value inside a larger expression", () => {
  expect(infer([0xd1, 0x71, 0x2c, 1, 0xa0])).toEqual({
    status: "inferred",
    source: 'return (AVM2.esc_xelem(value) + "suffix");',
  });
  expect(infer([0xd1, 0x72, 0x29, 0xd1, 0x78])).toEqual({
    status: "inferred",
    source: "void (AVM2.esc_xattr(value));\nreturn AVM2.checkfilter(value);",
  });
});

it.each([0x71, 0x72, 0x78])(
  "leaves an E4X operation without a value opaque",
  (opcode) => {
    expect(infer([opcode])).toEqual({ status: "malformed", offset: 0 });
  },
);

it.each([
  [0x71, "AVM2"],
  [0x72, "AVM2"],
  [0x78, "AVM2"],
] as const)(
  "refuses the E4X operation %# when its helper is shadowed",
  (opcode, parameter) => {
    expect(infer([0xd1, opcode], parameter)).toEqual({
      status: "unsupported",
      offset: 1,
    });
  },
);
