import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: [""],
  names: [null, "pos", null, "read", "items", null],
  runtimeNames: new Map([[5, "run"]]),
  indexedNames: new Set([2]),
  qualifiedNames: new Set<number>(),
};
const infer = (code: readonly number[], param = "xs", budget = 4096) =>
  inferAvm2(Buffer.from(code), pools, new Budget(budget), {
    locals: 6,
    maxStack: 4,
    scopeLimit: 1,
    parameterNames: [param, "other"],
  });
const call = [
  0xd0, 0x46, 3, 0, 0x5e, 1, 0x5e, 1, 0x66, 1, 0x2a, 0x73, 0xd7, 0xc0, 0x68, 1,
  0xd3, 0x66, 2, 0x48,
];
it("selects the collection once, before looking up the counter", () => {
  expect(infer(call)).toEqual({
    status: "inferred",
    source: [
      "var receiver10 = (this).read();",
      "var target10 = AVM2.findproperty(1);",
      "var saved10 = pos;",
      "var local3 = int(saved10);",
      "(target10).pos = int(int(saved10) + 1);",
      "return (receiver10)[local3];",
    ].join("\n"),
  });
});
it("uses the old index from another object after a decrement", () => {
  expect(
    infer([
      0xd1, 0xd2, 0xd2, 0x66, 1, 0x2a, 0x73, 0xd7, 0xc1, 0x61, 1, 0xd3, 0x66, 2,
      0x48,
    ]),
  ).toEqual({
    status: "inferred",
    source:
      "var saved5 = (other).pos;\nvar local3 = int(saved5);\n(other).pos = int(int(saved5) - 1);\nreturn (xs)[local3];",
  });
});
it("keeps a prefix increment and a long local index", () => {
  expect(
    infer([
      0xd1, 0x5d, 1, 0x5e, 1, 0x66, 1, 0xc0, 0x73, 0x2a, 0x63, 4, 0x68, 1, 0x62,
      4, 0x66, 2, 0x48,
    ]),
  ).toEqual({
    status: "inferred",
    source:
      "var target9 = AVM2.findpropstrict(1);\nvar local4 = int(int(int(pos) + 1));\n(target9).pos = local4;\nreturn (xs)[local4];",
  });
});
it.each([
  [15, 4],
  [16, 0xd1],
  [17, 0x61],
  [18, 1],
])("requires matching target, register and index at byte %s", (offset, op) => {
  expect(infer(call.with(offset, op))).toMatchObject({ status: "unsupported" });
});
it("declines an unresolved collection or a computed store target", () => {
  for (const prefix of [
    [0x5e, 4, 0xd2],
    [0xd1, 0xd2, 0x66, 4],
  ])
    expect(
      infer([...prefix, 0xd2, 0x2a, 0xd7, 0x68, 1, 0xd3, 0x66, 2, 0x48]),
    ).toMatchObject({ status: "unsupported" });
});
it("bounds receiver temporaries and rejects a truncated index", () => {
  expect(infer(call, "receiver10")).toMatchObject({ status: "unsupported" });
  expect(infer(call, "xs", 70)).toMatchObject({ status: "limited" });
  expect(infer([...call.slice(0, 18), 0x80])).toMatchObject({
    status: "malformed",
  });
});

it("does not reuse an index from a completed array write at the next field assignment", () => {
  expect(
    infer([
      0xd1, 0xd2, 0x24, 9, 0x2a, 0xd7, 0x68, 2, 0xd1, 0xd2, 0x24, 3, 0x68, 1,
      0xd3, 0x66, 2, 0x48,
    ]),
  ).toEqual({ status: "unsupported", offset: 12 });
});

const beforeUse = call.slice(0, -3);
it.each([
  [0x46, 0x48, "return (receiver10).read(local3);"],
  [0x4f, 0x47, "(receiver10).read(local3);"],
] as const)(
  "passes the saved value to a method after updating the property %#",
  (op, end, statement) => {
    expect(infer([...beforeUse, op, 3, 1, end])).toEqual({
      status: "inferred",
      source: [
        "var receiver10 = (this).read();",
        "var target10 = AVM2.findproperty(1);",
        "var saved10 = pos;",
        "var local3 = int(saved10);",
        "(target10).pos = int(int(saved10) + 1);",
        statement,
      ].join("\n"),
    });
  },
);
it.each([
  [0x46, 3, 0, 0x48],
  [0x46, 3, 2, 0x48],
  [0x46, 2, 1, 0x48],
  [0x4f, 2, 1, 0x47],
  [0x46, 5, 1, 0x48],
])("requires one argument and a static method name %#", (...bytes) => {
  expect(infer([...beforeUse, ...bytes])).toMatchObject({
    status: "unsupported",
  });
});
it("checks the call operands and the source allowance", () => {
  expect(infer([...beforeUse, 0x46, 3, 0x80])).toMatchObject({
    status: "malformed",
  });
  expect(infer([...beforeUse, 0x46, 3, 1, 0x48], "xs", 126)).toMatchObject({
    status: "limited",
  });
});
