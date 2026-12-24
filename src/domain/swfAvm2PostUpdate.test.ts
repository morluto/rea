import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: [""],
  names: [null, "saved1", "saved4", "read", null],
  indexedNames: new Set([4]),
  qualifiedNames: new Set<number>(),
};
const infer = (code: readonly number[], name = "x", budget = 4096) =>
  inferAvm2(Buffer.from(code), pools, new Budget(budget), {
    locals: 6,
    maxStack: 3,
    scopeLimit: 0,
    parameterNames: [name, "y"],
  });

it.each([
  [
    [0xd1, 0xc2, 1, 0x48],
    "var saved1 = x;\nx = int(int(x) + 1);\nreturn saved1;",
  ],
  [
    [0xd2, 0xc3, 2, 0x73, 0x48],
    "var saved1 = y;\ny = int(int(y) - 1);\nreturn int(saved1);",
  ],
  [
    [0xd1, 0xc2, 1, 0x73, 0x63, 5, 0x62, 5, 0x48],
    "var saved1 = x;\nx = int(int(x) + 1);\nvar local5 = int(saved1);\nreturn local5;",
  ],
  [
    [0xd1, 0xc2, 1, 0xd7, 0xd1, 0xc2, 1, 0xd6, 0xd3, 0x48],
    "var saved1 = x;\nx = int(int(x) + 1);\nvar local3 = saved1;\nvar saved5 = x;\nx = int(int(x) + 1);\ny = saved5;\nreturn local3;",
  ],
] as const)(
  "captures an old register value exactly once in %j",
  (code, source) => {
    expect(infer(code)).toEqual({ status: "inferred", source });
  },
);
it.each([
  [0xd1, 0xc2, 2, 0x48],
  [0xd1, 0xd1, 0xc2, 1, 0xd6, 0x48],
  [0xd1, 0xc2, 1, 0xd2, 0xa0, 0x48],
  [0xd1, 0xc2, 1, 0x12, 4, 0, 0, 0x10, 0xf7, 255, 255, 0x47],
  [0xd1, 0xc2, 1, 0x73, 0x12, 4, 0, 0, 0x10, 0xf6, 255, 255, 0x47],
  [0xd0, 0x46, 3, 0, 0xc2, 1, 0x48],
  [0xd1, 0xc2, 1, 0xd6, 0x60, 1, 0x48],
  [0x60, 2, 0xd6, 0xd1, 0xc2, 1, 0x48],
])("rejects ambiguous saved values in case %#", (...bytes) => {
  expect(infer(bytes)).toMatchObject({ status: "unsupported" });
});
it("checks for a parameter with the generated name", () => {
  expect(infer([0xd1, 0xc2, 1, 0x48], "saved1")).toEqual({
    status: "unsupported",
    offset: 1,
  });
});
it("charges the snapshot statement", () => {
  expect(infer([0xd1, 0xc2, 1, 0x48], "x", 12)).toEqual({
    status: "limited",
    offset: 1,
  });
});

it.each([
  [
    [0xd1, 0xd2, 0xc2, 2, 0x66, 4, 0x73, 0x48],
    "var receiver2 = x;\nvar saved2 = y;\ny = int(int(y) + 1);\nreturn int((receiver2)[saved2]);",
  ],
  [
    [0xd0, 0x46, 3, 0, 0xd1, 0xc3, 1, 0x66, 4, 0x48],
    "var receiver5 = (this).read();\nvar saved5 = x;\nx = int(int(x) - 1);\nreturn (receiver5)[saved5];",
  ],
  [
    [0xd1, 0xd1, 0xc2, 1, 0x66, 4, 0x48],
    "var receiver2 = x;\nvar saved2 = x;\nx = int(int(x) + 1);\nreturn (receiver2)[saved2];",
  ],
] as const)(
  "evaluates the receiver before updating a local index %#",
  (code, source) => {
    expect(infer(code)).toEqual({ status: "inferred", source });
  },
);
it.each([
  [[0xd1, 0xd2, 0xc2, 2, 0x66, 3, 0x48], "unsupported"],
  [[0xd1, 0xd2, 0xc2, 2, 0x66, 0x80], "malformed"],
  [[0xd1, 0xd2, 0xc2, 1, 0x66, 4, 0x48], "unsupported"],
  [[0x5e, 3, 0xd1, 0xc2, 1, 0x66, 4, 0x48], "unsupported"],
  [[0xd1, 0xd1, 0xd2, 0xc2, 2, 0x66, 4, 0x48], "unsupported"],
] as const)(
  "requires one complete indexed read after the local update %#",
  (code, status) => {
    expect(infer(code)).toMatchObject({ status });
  },
);
it("reserves and charges the receiver before updating the local", () => {
  const code = [0xd1, 0xd2, 0xc2, 2, 0x66, 4, 0x48];
  expect(infer(code, "receiver2")).toEqual({
    status: "unsupported",
    offset: 2,
  });
  expect(infer(code, "x", 21)).toEqual({ status: "limited", offset: 2 });
});

const guardedReturn = [3, 0, 0, 0x24, 1, 0x48, 0x47];

it.each([
  [
    [0xd0, 0x46, 3, 0, 0xd1, 0xc2, 1, 0x0e],
    "var left5 = (this).read();\nvar saved5 = x;\nx = int(int(x) + 1);\nif ((left5 > saved5)) {\n  return 1;\n}",
  ],
  [
    [0xd2, 0xd2, 0xc3, 2, 0x19],
    "var left2 = y;\nvar saved2 = y;\ny = int(int(y) - 1);\nif (!((left2 === saved2))) {\n  return 1;\n}",
  ],
] as const)(
  "captures both comparison operands before a postfix update %#",
  (prefix, source) => {
    expect(infer([...prefix, ...guardedReturn])).toEqual({
      status: "inferred",
      source,
    });
  },
);

it.each([
  [0xd2, 0xd1, 0xc2, 2, 0x13],
  [0xd1, 0xd2, 0xd1, 0xc2, 1, 0x0f],
  [0x5e, 3, 0xd1, 0xc2, 1, 0x13],
  [0xd2, 0xd1, 0xc2, 1, 0x12],
])("rejects ambiguous comparison operands in case %#", (...code) => {
  expect(infer([...code, ...guardedReturn])).toMatchObject({
    status: "unsupported",
  });
});

it("keeps comparison temporaries separate from parameters and charges for them", () => {
  const code = [0xd2, 0xd1, 0xc2, 1, 0x13, ...guardedReturn];
  expect(infer(code, "left2")).toEqual({ status: "unsupported", offset: 2 });
  expect(infer(code, "x", 20)).toEqual({ status: "limited", offset: 2 });
});
