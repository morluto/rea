import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: ["", "hello "],
  names: [null, "String", "Object", "Widget"],
  qualifiedNames: new Set<number>(),
};
const infer = (code: readonly number[], parameter = "name") =>
  inferAvm2(Buffer.from([...code, 0x48]), pools, new Budget(4096), {
    maxStack: 3,
    locals: 2,
    scopeLimit: 0,
    parameterNames: [parameter],
  });

it.each([
  [[0x2c, 1, 0xd1, 0xa0, 0x80, 1], '("hello " + name)'],
  [[0xd1, 0x2c, 1, 0xa0, 0x85], '(name + "hello ")'],
  [[0x2c, 1, 0x82, 0x85], '"hello "'],
  [[0x20, 0x85], "null"],
  [[0x21, 0x80, 1], "null"],
  [[0x21, 0x89], "null"],
  [[0x21, 0x82], "undefined"],
  [[0x21, 0x70], "String(undefined)"],
  [[0xd1, 0x80, 1], "AVM2.coerce_s(name)"],
  [[0xd1, 0x80, 2], "AVM2.coerce_o(name)"],
  [[0xd1, 0x85], "AVM2.coerce_s(name)"],
  [[0xd1, 0x89], "AVM2.coerce_o(name)"],
  [[0xd1, 0x70, 0x85], "String(name)"],
  [[0xd0, 0x46, 3, 0, 0x82], "(this).Widget()"],
  [[0xd1, 0x24, 1, 0xa0, 0x85], "AVM2.coerce_s((name + 1))"],
] as const)("keeps the value and null behavior for %j", (code, expression) => {
  expect(infer(code)).toEqual({
    status: "inferred",
    source: `return ${expression};`,
  });
});

it.each([
  [[0x80, 1], "malformed", 0],
  [[0x82], "malformed", 0],
  [[0x85], "malformed", 0],
  [[0x89], "malformed", 0],
  [[0x70], "malformed", 0],
  [[0xd1, 0x80, 0], "malformed", 1],
  [[0xd1, 0x80, 4], "malformed", 1],
  [[0xd1, 0x80, 3], "unsupported", 1],
  [[0x5d, 1, 0x82], "unsupported", 2],
  [[0x5d, 1, 0x85], "unsupported", 2],
] as const)(
  "keeps incomplete or ambiguous conversion %j opaque",
  (code, status, offset) => {
    expect(infer(code)).toEqual({ status, offset });
  },
);

it("refuses a conversion if a parameter shadows the printed helper", () => {
  expect(infer([0xd1, 0x70], "String")).toEqual({
    status: "unsupported",
    offset: 1,
  });
  expect(infer([0xd1, 0x85], "AVM2")).toEqual({
    status: "unsupported",
    offset: 1,
  });
});
