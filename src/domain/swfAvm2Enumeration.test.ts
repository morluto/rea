import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: [""],
  names: [null, "getIndex"],
  qualifiedNames: new Set<number>(),
};
const infer = (
  code: readonly number[],
  first = "obj",
  budget = 4096,
  maxStack = 3,
) =>
  inferAvm2(Buffer.from(code), pools, new Budget(budget), {
    locals: 6,
    maxStack,
    scopeLimit: 1,
    parameterNames: [first, "pos", "item"],
  });

it.each([
  [0x1e, "nextname"],
  [0x1f, "hasnext"],
  [0x23, "nextvalue"],
] as const)("evaluates the receiver before the index for %s", (op, name) => {
  expect(infer([0xd1, 0xd2, 0x46, 1, 0, op, 0x48])).toEqual({
    status: "inferred",
    source: `return AVM2.${name}(obj, (pos).getIndex());`,
  });
  expect(infer([0xd2, op, 0x48])).toEqual({ status: "malformed", offset: 1 });
  expect(infer([0xd1, 0xd2, op, 0x48], "AVM2")).toMatchObject({
    status: "unsupported",
  });
});
it.each([
  [0x1e, "nextname"],
  [0x23, "nextvalue"],
] as const)(
  "keeps the two mutable locals in the loop test for %s",
  (op, name) => {
    expect(
      infer([
        0x10,
        5,
        0,
        0,
        0x09,
        0xd1,
        0xd2,
        op,
        0xd7,
        0x32,
        1,
        2,
        0x11,
        0xf4,
        0xff,
        0xff,
        0xd3,
        0x48,
      ]),
    ).toEqual({
      status: "inferred",
      source: `while (AVM2.hasnext2(obj, pos)) {\n  item = AVM2.${name}(obj, pos);\n}\nreturn item;`,
    });
  },
);
it("checks stack capacity and charges the generated enumeration expression", () => {
  const code = [0x32, 1, 2, 0x48];
  expect(infer(code)).toEqual({
    status: "inferred",
    source: "return AVM2.hasnext2(obj, pos);",
  });
  expect(infer(code, "obj", 20)).toMatchObject({ status: "limited" });
  expect(infer(code, "obj", 100, 0)).toMatchObject({ status: "malformed" });
});
it.each([
  [[0x32, 0, 2, 0x48], "unsupported"],
  [[0x32, 1, 0, 0x48], "unsupported"],
  [[0x32, 1, 1, 0x48], "unsupported"],
  [[0x32, 1, 4, 0x48], "unsupported"],
  [[0x32, 6, 1, 0x48], "malformed"],
  [[0x32, 1, 6, 0x48], "malformed"],
  [[0x32, 1, 0x80], "malformed"],
  [[0xd1, 0x32, 1, 2, 0x11, 1, 0, 0, 0x47, 0x48], "unsupported"],
  [[0x32, 1, 2, 0xd1, 0xa0, 0x48], "unsupported"],
  [[0x5e, 1, 0xd2, 0x1e, 0x48], "unsupported"],
] as const)("declines unsafe enumerations %#", (code, status) =>
  expect(infer(code)).toMatchObject({ status }),
);

it.each([
  [[0xd7, 0xd3], "item = AVM2.hasnext2(obj, pos);\nreturn item;"],
  [
    [0x76, 0xd7, 0xd3],
    "item = Boolean(AVM2.hasnext2(obj, pos));\nreturn item;",
  ],
  [
    [0x81, 0x63, 4, 0x62, 4],
    "var local4 = Boolean(AVM2.hasnext2(obj, pos));\nreturn local4;",
  ],
  [
    [0x76, 0x63, 5, 0xd2],
    "var local5 = Boolean(AVM2.hasnext2(obj, pos));\nreturn pos;",
  ],
  [[0x63, 4, 0xd1], "var local4 = AVM2.hasnext2(obj, pos);\nreturn obj;"],
] as const)(
  "stores the enumeration result before the next local read %#",
  (instructions, source) => {
    const code = [0x32, 1, 2, ...instructions, 0x48];
    expect(infer(code)).toEqual({ status: "inferred", source });
    expect(infer(code, "obj", Buffer.byteLength(source) - 1)).toMatchObject({
      status: "limited",
    });
  },
);

it.each([
  [[0x32, 1, 2, 0x76, 0xd1, 0xa0, 0x48], "unsupported"],
  [[0x32, 1, 2, 0x76, 0x63], "malformed"],
  [[0x32, 1, 2, 0x63, 6, 0x47], "malformed"],
  [[0x32, 1, 2, 0x63, 0, 0x47], "unsupported"],
] as const)(
  "checks the consumer of a stored enumeration result %#",
  (code, status) => {
    expect(infer(code)).toMatchObject({ status });
  },
);

it("does not hide a shadowed Boolean conversion in the listing", () => {
  expect(infer([0x32, 1, 2, 0x76, 0xd7, 0xd3, 0x48], "Boolean")).toMatchObject({
    status: "unsupported",
  });
});

it("keeps Boolean conversions in enumeration tests and returns", () => {
  expect(infer([0x32, 1, 2, 0x76, 0x48])).toEqual({
    status: "inferred",
    source: "return Boolean(AVM2.hasnext2(obj, pos));",
  });
  expect(
    infer([0x32, 1, 2, 0x81, 0x12, 2, 0, 0, 0xd3, 0x48, 0xd2, 0x48]),
  ).toEqual({
    status: "inferred",
    source:
      "if (Boolean(AVM2.hasnext2(obj, pos))) {\n  return item;\n}\nreturn pos;",
  });
});
