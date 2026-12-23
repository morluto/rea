import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: [""],
  names: [null, "Counter", "sum", null, "load"],
  indexedNames: new Set([3]),
  qualifiedNames: new Set<number>(),
};
const infer = (code: readonly number[], maxStack = 4, budget = 4096) =>
  inferAvm2(Buffer.from(code), pools, new Budget(budget), {
    maxStack,
    locals: 6,
    scopeLimit: 0,
    parameterNames: ["x", "y", "z", "count"],
  });

it.each([
  [
    [0x60, 1, 0xd1, 0xc2, 1, 0xd1, 0xd1, 0x46, 2, 3, 0x48],
    "return (Counter).sum(x, (x = int(int(x) + 1)), x);",
  ],
  [
    [0xd1, 0xc3, 4, 0x62, 4, 0x66, 3, 0x48],
    "return (x)[(count = int(int(count) - 1))];",
  ],
  [
    [0xd0, 0x46, 4, 0, 0xc2, 2, 0x62, 2, 0xc5, 0x48],
    "return AVM2.add_i((this).load(), (y = int(int(y) + 1)));",
  ],
  [
    [0xd1, 0xc2, 1, 0xd1, 0xc3, 1, 0xd1, 0x56, 3, 0x48],
    "return [x, (x = int(int(x) + 1)), (x = int(int(x) - 1))];",
  ],
  [
    [0xd1, 0x12, 6, 0, 0, 0xd1, 0xc3, 3, 0xd3, 0xa0, 0x48, 0xd3, 0x48],
    "if (x) {\n  return (x + (z = int(int(z) - 1)));\n}\nreturn z;",
  ],
] as const)(
  "keeps a prefix update in evaluation order in %j",
  (code, source) => {
    expect(infer(code)).toEqual({ status: "inferred", source });
  },
);

it.each([
  [[0xd1, 0xc2, 1, 0xd2, 0xa0, 0x48], "unsupported"],
  [[0xd1, 0xc2, 2, 0x62, 3, 0xa0, 0x48], "unsupported"],
  [[0xd1, 0xc3, 0, 0xd0, 0xa0, 0x48], "unsupported"],
  [[0xd1, 0xc3, 5, 0x62, 5, 0xa0, 0x48], "unsupported"],
  [[0xd1, 0xc3, 6, 0x62, 6, 0xa0, 0x48], "malformed"],
  [[0xd1, 0xc2, 1, 0x62, 0x80], "malformed"],
] as const)(
  "checks the updated and reloaded registers in %j",
  (code, status) => {
    expect(infer(code)).toMatchObject({ status });
  },
);

it("charges the assignment and checks the reloaded stack slot", () => {
  const code = [0xd1, 0xc2, 1, 0xd1, 0xa0, 0x48];
  expect(infer(code, 1)).toMatchObject({ status: "malformed" });
  expect(infer(code, 2, 15)).toEqual({ status: "limited", offset: 1 });
});
