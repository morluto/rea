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

const fromObject = (code: number[], name = "counter", budget = 4096) =>
  inferAvm2(
    Buffer.from(code),
    { ...pools, names: [null, "first", "second"] },
    new Budget(budget),
    {
      maxStack: 4,
      locals: 2,
      scopeLimit: 0,
      parameterNames: [name],
    },
  );

const calls = [0xd1, 0x46, 1, 0, 0xd1, 0x46, 2, 0, 0x2b, 0xa0, 0x48];

it("calls both methods on the same object in the original order", () => {
  expect(fromObject(calls)).toEqual({
    status: "inferred",
    source:
      "var operand8_0 = (counter).first();\nvar operand8_1 = (counter).second();\nreturn (operand8_1 + operand8_0);",
  });
});

it("reads both getters once before swapping their values", () => {
  expect(
    fromObject([0xd1, 0x66, 1, 0xd1, 0x66, 2, 0x2b, 0x2b, 0xa1, 0x48]),
  ).toEqual({
    status: "inferred",
    source:
      "var operand6_0 = (counter).first;\nvar operand6_1 = (counter).second;\nreturn (operand6_0 - operand6_1);",
  });
});

it("moves a scope past a literal without consuming it", () => {
  expect(fromObject([0x2c, 1, 0x5d, 1, 0x2b, 0x46, 1, 1, 0x48])).toEqual({
    status: "inferred",
    source: 'return first("hello ");',
  });
});

it("keeps an earlier operand below two swapped literals", () => {
  expect(infer([0x2c, 1, 0x2c, 1, 0x2c, 2, 0x2b, 0xa0, 0xa0])).toEqual({
    status: "inferred",
    source: 'return ("hello " + ("world" + "hello "));',
  });
});

it("declines an earlier live operand before two calls", () => {
  expect(fromObject([0xd1, ...calls.slice(0, -1), 0xa0, 0x48])).toEqual({
    status: "unsupported",
    offset: 9,
  });
});

it("guards generated names and charges both temporaries", () => {
  expect(fromObject(calls, "operand8_1")).toEqual({
    status: "unsupported",
    offset: 8,
  });
  expect(fromObject(calls, "counter", 72)).toEqual({
    status: "limited",
    offset: 8,
  });
});

it("does not move calls out of a conditional branch", () => {
  expect(
    fromObject([0xd1, 0x12, calls.length, 0, 0, ...calls, 0x21, 0x48]),
  ).toEqual({
    status: "unsupported",
    offset: 13,
  });
});
