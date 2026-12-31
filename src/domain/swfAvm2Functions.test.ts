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
    maxStack: 4,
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

const postfixArgument = [
  0xd1, 0xd0, 0xd2, 0xd2, 0x75, 0x2a, 0x93, 0x75, 0xd6, 0x41, 2, 0x48,
];

it("keeps an earlier argument that reads the updated parameter", () => {
  expect(infer(postfixArgument)).toEqual({
    status: "inferred",
    source: [
      "var operand5_0 = trace;",
      "var operand5_1 = this;",
      "var operand5_2 = hello;",
      "var saved5 = Number(hello);",
      "hello = Number((Number(saved5) - 1));",
      "return AVM2.call(operand5_0, operand5_1, operand5_2, saved5);",
    ].join("\n"),
  });
});

it("evaluates the callee and receiver before a prefix update", () => {
  expect(
    infer([
      0xd0, 0x46, 1, 0, 0xd1, 0x46, 1, 0, 0xd2, 0x91, 0x2a, 0x75, 0xd6, 0x41, 1,
      0x48,
    ]),
  ).toEqual({
    status: "inferred",
    source: [
      "var operand10_0 = (this).trace();",
      "var operand10_1 = (trace).trace();",
      "var saved10 = (Number(hello) + 1);",
      "hello = Number(saved10);",
      "return AVM2.call(operand10_0, operand10_1, saved10);",
    ].join("\n"),
  });
});

it("evaluates the preceding call before saving the last argument", () => {
  expect(
    infer([
      0xd1, 0xd0, 0xd1, 0xd0, 0x41, 0, 0xd2, 0x75, 0x2a, 0x91, 0x82, 0xd6, 0x41,
      0x82, 0, 0x48,
    ]),
  ).toEqual({
    status: "inferred",
    source: [
      "var operand8_0 = trace;",
      "var operand8_1 = this;",
      "var operand8_2 = AVM2.call(trace, this);",
      "var saved8 = Number(hello);",
      "hello = (Number(saved8) + 1);",
      "return AVM2.call(operand8_0, operand8_1, operand8_2, saved8);",
    ].join("\n"),
  });
});

it.each([
  [[0x5d, 1, ...postfixArgument.slice(1)], "unsupported"],
  [[0x31, 1, ...postfixArgument.slice(1)], "unsupported"],
  [postfixArgument.with(8, 0xd4), "unsupported"],
  [postfixArgument.with(10, 4), "malformed"],
  [postfixArgument.slice(0, 10), "malformed"],
] as const)(
  "declines an ambiguous or malformed call update %#",
  (body, status) => {
    expect(infer(body)).toMatchObject({ status });
  },
);

it("counts the extra copy on the stack before the call", () => {
  expect(infer(postfixArgument, 4)).toEqual({ status: "malformed", offset: 5 });
});

it("guards operand temporaries and charges them before emitting the update", () => {
  const code = [0xd1, 0xd0, 0xd1, 0x2a, 0x91, 0x75, 0xd5, 0x41, 1, 0x48];
  expect(direct(code)).toMatchObject({ status: "inferred" });
  expect(direct(code, "operand3_1")).toEqual({
    status: "unsupported",
    offset: 3,
  });
  expect(direct(code, "fn", 25)).toEqual({ status: "limited", offset: 3 });
});

it("keeps a constructed argument across register updates", () => {
  expect(
    infer([0xd1, 0xd2, 0x75, 0x2a, 0x93, 0x75, 0xd6, 0x42, 1, 0x48]),
  ).toEqual({
    status: "inferred",
    source: [
      "var operand3_0 = trace;",
      "var saved3 = Number(hello);",
      "hello = Number((Number(saved3) - 1));",
      "return new (operand3_0)(saved3);",
    ].join("\n"),
  });
});
