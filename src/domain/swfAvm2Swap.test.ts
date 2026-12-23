import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: ["", "hello ", "world"],
  names: [null],
  qualifiedNames: new Set<number>(),
};

const infer = (code: readonly number[]) =>
  inferAvm2(Buffer.from([...code, 0x48]), pools, new Budget(4096), {
    maxStack: 3,
    locals: 1,
    scopeLimit: 0,
    parameterNames: [],
  });

it("reads swap before combining operands", () => {
  expect(infer([0x2c, 1, 0x2c, 2, 0x2b, 0xa0])).toEqual({
    status: "inferred",
    source: 'return ("world" + "hello ");',
  });
});

it("refuses swap when fewer than two values are on the stack", () => {
  expect(infer([0x2b])).toEqual({ status: "malformed", offset: 0 });
  expect(infer([0x2c, 1, 0x2b])).toEqual({ status: "malformed", offset: 2 });
});
