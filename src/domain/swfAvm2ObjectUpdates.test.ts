import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: ["", "item", "key", "third", "__proto__"],
  names: [null, "pos", "load", null, "field14_0"],
  indexedNames: new Set([3]),
  qualifiedNames: new Set<number>(),
};

const infer = (
  code: readonly number[],
  name = "other",
  maxStack = 8,
  budget = 4096,
) =>
  inferAvm2(Buffer.from(code), pools, new Budget(budget), {
    locals: 5,
    parameterNames: [name],
    scopeLimit: 1,
    maxStack,
  });

const first = [0x2c, 1, 0xd0, 0x46, 2, 0];
const update = [
  0x2c, 2, 0x5e, 1, 0x5e, 1, 0x66, 1, 0x2a, 0x73, 0xd6, 0xc0, 0x68, 1, 0xd2,
];
const pair = [...first, ...update, 0x55, 2, 0x48];

it("captures earlier fields before the store target, getter and post-increment", () => {
  expect(infer(pair)).toEqual({
    status: "inferred",
    source: [
      "var field14_0 = (this).load();",
      "var target14 = AVM2.findproperty(1);",
      "var saved14 = pos;",
      "var local2 = int(saved14);",
      "(target14).pos = int(int(saved14) + 1);",
      'return { "item": field14_0, "key": local2 };',
    ].join("\n"),
  });
});

it("reads the next field after updating the first one", () => {
  expect(infer([...update, ...first, 0x55, 2, 0x48])).toEqual({
    status: "inferred",
    source: [
      "var target8 = AVM2.findproperty(1);",
      "var saved8 = pos;",
      "var local2 = int(saved8);",
      "(target8).pos = int(int(saved8) + 1);",
      'return { "key": local2, "item": (this).load() };',
    ].join("\n"),
  });
});

it("keeps multiple earlier values and the converted prefix decrement", () => {
  expect(
    infer([
      ...first,
      0x2c,
      3,
      0xd1,
      0x66,
      1,
      0x2c,
      2,
      0xd1,
      0xd1,
      0x66,
      1,
      0xc1,
      0x73,
      0x2a,
      0x63,
      4,
      0x61,
      1,
      0x62,
      4,
      0x55,
      3,
      0x48,
    ]),
  ).toEqual({
    status: "inferred",
    source: [
      "var field19_0 = (this).load();",
      "var field19_1 = (other).pos;",
      "var local4 = int(int(int((other).pos) - 1));",
      "(other).pos = local4;",
      'return { "item": field19_0, "third": field19_1, "key": local4 };',
    ].join("\n"),
  });
});

it("preserves a single literal key", () => {
  expect(infer([...update, 0x55, 1, 0x48])).toMatchObject({
    status: "inferred",
    source: expect.stringContaining('return { "key": local2 };'),
  });
});

it.each([
  [pair.with(1, 2), "unsupported"],
  [pair.with(1, 4), "unsupported"],
  [pair.with(19, 2), "unsupported"],
  [pair.with(20, 0xd1), "unsupported"],
  [pair.with(21, 0x56), "unsupported"],
  [pair.with(22, 3), "malformed"],
  [[0x5e, 1, 0x26, ...update, 0x55, 2, 0x48], "unsupported"],
  [[0x2c, 1, 0x5e, 1, ...update, 0x55, 2, 0x48], "unsupported"],
  [[0x2c, 1, 0x26, 0x26, ...update, 0x55, 2, 0x48], "unsupported"],
] as const)("declines an invalid object update in case %#", (code, status) => {
  expect(infer(code)).toMatchObject({ status });
});

it("bounds pending values and reserves the generated field name", () => {
  expect(infer(pair, "field14_0")).toMatchObject({ status: "unsupported" });
  expect(infer(pair, "other", 5)).toMatchObject({ status: "malformed" });
  expect(infer(pair, "other", 8, 60)).toMatchObject({ status: "limited" });
  expect(infer([...pair.slice(0, -1), 0x60, 4, 0xa0, 0x48])).toMatchObject({
    status: "unsupported",
  });
});

it("keeps literal string receivers available to indexed reads", () => {
  expect(infer([0x2c, 1, ...update.slice(2), 0x66, 3, 0x48])).toMatchObject({
    status: "inferred",
    source: expect.stringContaining('return ("item")[local2];'),
  });
});
