import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { inferAvm2 } from "./swfAvm2.js";

const infer = (body: readonly number[], maxStack = 5) => {
  const abc = inspectAbc(
    traceAbc(body, {
      signature: [2, 0, 0, 0, 0, 128, 1, 2],
      locals: 4,
      maxStack,
      secondBody: [0x26, 0x48],
    }),
    new Budget(8192),
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!.reconstruction;
};

it.each([
  [[0x40, 1, 0x48], "return AVM2.newfunction(1);"],
  [
    [0x40, 0, 0x20, 0x41, 0, 0x48],
    "return AVM2.call(AVM2.newfunction(0), null);",
  ],
  [
    [0xd1, 0xd0, 0xd2, 0x24, 4, 0x41, 2, 0x48],
    "return AVM2.call(trace, this, hello, 4);",
  ],
  [
    [0xd0, 0x30, 0xd1, 0x64, 0x2c, 2, 0x41, 1, 0x73, 0x48],
    'return int(AVM2.call(trace, AVM2.global, "hello"));',
  ],
  [
    [0x40, 1, 0xd7, 0xd3, 0xd0, 0x41, 0, 0x48],
    "var local3 = AVM2.newfunction(1);\nreturn AVM2.call(local3, this);",
  ],
  [
    [0xd0, 0x46, 1, 0, 0xd1, 0x46, 1, 0, 0xd2, 0x46, 1, 0, 0x41, 1, 0x48],
    "return AVM2.call((this).trace(), (trace).trace(), (hello).trace());",
  ],
] as const)(
  "keeps the callee, receiver and argument order in %j",
  (body, source) => {
    expect(infer(body)).toEqual({ status: "inferred", source });
  },
);

it.each([
  [[0x40, 2, 0x48], "malformed"],
  [[0x40, 0x80], "malformed"],
  [[0x64, 0x48], "malformed"],
  [[0xd1, 0x41, 0, 0x48], "malformed"],
  [[0xd1, 0xd2, 0x41, 1, 0x48], "malformed"],
  [[0xd1, 0xd2, 0x41, 0xff, 0xff, 0xff, 0xff, 3, 0x48], "malformed"],
  [[0x5d, 1, 0xd0, 0x41, 0, 0x48], "unsupported"],
  [[0xd1, 0x5d, 1, 0x41, 0, 0x48], "unsupported"],
  [[0xd1, 0xd2, 0x31, 1, 0x41, 1, 0x48], "unsupported"],
] as const)(
  "refuses incomplete or ambiguous function operands %#",
  (code, status) => {
    expect(infer(code)).toMatchObject({ status });
  },
);
it("checks the declared stack bound before a call", () => {
  expect(infer([0xd1, 0x40, 1, 0x41, 0, 0x48], 1)).toEqual({
    status: "malformed",
    offset: 1,
  });
});
const direct = (code: number[], name = "fn", budget = 4096) => {
  const limits = {
    maxStack: 3,
    locals: 2,
    scopeLimit: 0,
    initialScope: 1,
    methodCount: 2,
    parameterNames: [name],
  };
  return inferAvm2(
    Buffer.from(code),
    {
      integers: [0],
      unsigned: [0],
      doubles: [NaN],
      strings: [""],
      names: [null],
      qualifiedNames: new Set(),
    },
    new Budget(budget),
    limits,
  );
};
it("uses the global receiver from the captured scope", () => {
  expect(direct([0xd1, 0x64, 0x41, 0, 0x48])).toEqual({
    status: "inferred",
    source: "return AVM2.call(fn, AVM2.global);",
  });
});
it.each([
  [0x40, 0, 0x48],
  [0xd1, 0x64, 0x41, 0, 0x48],
  [0xd1, 0xd0, 0x41, 0, 0x48],
])("declines a shadowed helper %#", (...code) => {
  expect(direct(code, "AVM2")).toMatchObject({ status: "unsupported" });
});
it("charges generated function text", () => {
  expect(direct([0x40, 1, 0x48], "fn", 9)).toEqual({
    status: "limited",
    offset: 0,
  });
});
