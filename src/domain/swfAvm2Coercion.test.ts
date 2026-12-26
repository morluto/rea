import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: ["", "hello "],
  names: [
    null,
    "String",
    "Object",
    "Widget",
    "model.Item",
    "int",
    "bad.Name",
    "bad-name",
    "model.class",
    null,
    "Array",
    "uint",
    "Number",
    "Boolean",
  ],
  qualifiedNames: new Set([4, 8]),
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
  [[0x20, 0x77], "AVM2.convert_o(null)"],
  [[0x21, 0x77], "AVM2.convert_o(undefined)"],
  [[0x21, 0x82], "undefined"],
  [[0x21, 0x70], "String(undefined)"],
  [[0xd1, 0x80, 1], "AVM2.coerce_s(name)"],
  [[0xd1, 0x80, 2], "AVM2.coerce_o(name)"],
  [[0xd1, 0x80, 3], "AVM2.coerce(name, Widget)"],
  [[0xd1, 0x80, 4], "AVM2.coerce(name, model.Item)"],
  [[0x2c, 1, 0x80, 4], 'AVM2.coerce("hello ", model.Item)'],
  [[0x20, 0x80, 5], "AVM2.coerce(null, int)"],
  [[0x21, 0x80, 11], "AVM2.coerce(undefined, uint)"],
  [[0xd1, 0x80, 12], "AVM2.coerce(name, Number)"],
  [[0xd1, 0x80, 13], "AVM2.coerce(name, Boolean)"],
  [[0x56, 0, 0x80, 10], "AVM2.coerce([], Array)"],
  [
    [0xd0, 0x46, 3, 0, 0x80, 4, 0x80, 4],
    "AVM2.coerce(AVM2.coerce((this).Widget(), model.Item), model.Item)",
  ],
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
  [[0x77], "malformed", 0],
  [[0xd1, 0x80, 0], "malformed", 1],
  [[0xd1, 0x80, 14], "malformed", 1],
  [[0x80, 4], "malformed", 0],
  [[0xd1, 0x80, 6], "unsupported", 1],
  [[0xd1, 0x80, 7], "unsupported", 1],
  [[0xd1, 0x80, 8], "unsupported", 1],
  [[0xd1, 0x80, 9], "unsupported", 1],
  [[0x5d, 1, 0x80, 4], "unsupported", 2],
  [[0x5d, 1, 0x82], "unsupported", 2],
  [[0x5d, 1, 0x85], "unsupported", 2],
] as const)(
  "keeps incomplete or ambiguous conversion %j opaque",
  (code, status, offset) => {
    expect(infer(code)).toEqual({ status, offset });
  },
);

it.each([
  [0x81, "Boolean(name)"],
  [0x83, "int(name)"],
  [0x84, "Number(name)"],
  [0x88, "uint(name)"],
] as const)("reads the %# conversion alias", (opcode, expression) => {
  expect(infer([0xd1, opcode])).toEqual({
    status: "inferred",
    source: `return ${expression};`,
  });
});

it("retains an object conversion while rejecting a shadowed helper", () => {
  expect(infer([0xd1, 0x77])).toEqual({
    status: "inferred",
    source: "return AVM2.convert_o(name);",
  });
  expect(infer([0xd1, 0x77], "AVM2")).toEqual({
    status: "unsupported",
    offset: 1,
  });
});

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

it.each(["model", "AVM2"])("declines a named coercion hidden by %s", (name) => {
  expect(infer([0xd1, 0x80, 4], name)).toEqual({
    status: "unsupported",
    offset: 1,
  });
});
it("charges a printed type name and helper before publishing the method", () => {
  expect(
    inferAvm2(Buffer.from([0xd0, 0x80, 4, 0x48]), pools, new Budget(20), {
      maxStack: 1,
      locals: 1,
      scopeLimit: 0,
    }),
  ).toEqual({ status: "limited", offset: 1 });
});

it.each([0xc2, 0xc3])("reads a signed coercion after local update %#", (op) => {
  const code = [0xd1, op, 1];
  const explicit = infer([...code, 0x73]);
  expect(explicit.status).toBe("inferred");
  expect(infer([...code, 0x83])).toEqual(explicit);
  expect(infer([...code, 0x88])).toMatchObject({ status: "unsupported" });
});
