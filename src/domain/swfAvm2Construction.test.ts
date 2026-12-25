import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: ["", "name", "count", "x-y", 'quote"', "__proto__"],
  names: [null, "Box", "read", "draw", "lib.Box", null],
  qualifiedNames: new Set([4]),
};
const infer = (
  code: readonly number[],
  maxStack = 8,
  budget = 4096,
  parameter = "x",
) =>
  inferAvm2(Buffer.from([...code, 0x48]), pools, new Budget(budget), {
    maxStack,
    locals: 3,
    scopeLimit: 0,
    parameterNames: [parameter, "y"],
  });

it.each([
  [[0x56, 0], "[]"],
  [[0x55, 0], "{}"],
  [[0xd1, 0xd2, 0x56, 2], "[x, y]"],
  [
    [0xd0, 0x46, 2, 0, 0xd0, 0x46, 3, 0, 0x56, 2],
    "[(this).read(), (this).draw()]",
  ],
  [[0x2c, 1, 0xd1, 0x2c, 2, 0xd2, 0x55, 2], '{ "name": x, "count": y }'],
  [
    [0x2c, 3, 0x26, 0x2c, 4, 0x27, 0x55, 2],
    '{ "x-y": true, "quote\\\"": false }',
  ],
  [[0x2c, 1, 0xd1, 0xd2, 0x56, 2, 0x55, 1], '{ "name": [x, y] }'],
  [[0x5d, 1, 0x4a, 1, 0], "new Box()"],
  [[0xd0, 0xd1, 0xd2, 0x4a, 1, 2], "new (this).Box(x, y)"],
  [[0xd1, 0x24, 1, 0xd2, 0x42, 2], "new (x)(1, y)"],
  [[0xd1, 0x42, 0, 0x66, 2], "(new (x)()).read"],
  [[0x5d, 4, 0xd1, 0x4a, 4, 1], "new lib.Box(x)"],
] as const)("preserves argument, key and value order in %j", (code, expr) => {
  expect(infer(code)).toEqual({
    status: "inferred",
    source: `return ${expr};`,
  });
});
it.each([
  [[0x56, 1], "malformed", 0],
  [[0x2c, 1, 0x55, 1], "malformed", 2],
  [[0xd1, 0xd2, 0x55, 1], "unsupported", 2],
  [[0x2c, 1, 0xd1, 0x2c, 1, 0xd2, 0x55, 2], "unsupported", 6],
  [[0x2c, 5, 0xd1, 0x55, 1], "unsupported", 3],
  [[0x5d, 2, 0x56, 1], "unsupported", 2],
  [[0x5d, 1, 0x42, 0], "unsupported", 2],
  [[0x5d, 1, 0x4a, 2, 0], "unsupported", 2],
  [[0x4a, 1, 0], "malformed", 0],
  [[0xd1, 0x42, 1], "malformed", 1],
  [[0xd0, 0x4a, 0, 0], "malformed", 1],
  [[0xd0, 0x4a, 5, 0], "unsupported", 1],
  [[0xd0, 0x4a, 4, 0], "unsupported", 1],
  [[0x55, 255, 255, 255, 255, 3], "malformed", 0],
  [[0x56, 255, 255, 255, 255, 3], "malformed", 0],
] as const)(
  "rejects invalid construction or ambiguous receiver %j",
  (code, status, offset) => {
    expect(infer(code)).toEqual({ status, offset });
  },
);
it("honors the method's maximum stack even for an empty array", () => {
  expect(infer([0x56, 0], 0)).toEqual({ status: "malformed", offset: 0 });
});
it("charges generated text before returning a large expression", () => {
  expect(infer([0xd1, 0xd2, 0x56, 2], 2, 7)).toEqual({
    status: "limited",
    offset: 2,
  });
});
it("does not turn a shadowed type name into a constructor", () => {
  expect(infer([0x5d, 1, 0x4a, 1, 0], 8, 4096, "Box")).toEqual({
    status: "unsupported",
    offset: 2,
  });
});
