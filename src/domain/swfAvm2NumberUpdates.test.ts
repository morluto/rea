import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const infer = (code: readonly number[]) => {
  const abc = inspectAbc(
    traceAbc([...code, 0x47], { locals: 2, signature: [1, 0, 0, 0, 0] }),
    new Budget(4096),
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!.reconstruction;
};

const trace = [0x5d, 1, 0x2c, 2, 0x4f, 1, 1];

it.each([
  [[0xd1, 0x91, 0x63, 1], "arg1 = (Number(arg1) + 1);"],
  [[0xd1, 0x93, 0x63, 1], "arg1 = (Number(arg1) - 1);"],
  [[0x92, 1], "arg1 = (Number(arg1) + 1);"],
  [[0x94, 1], "arg1 = (Number(arg1) - 1);"],
] as const)("updates a Number value %#", (code, source) => {
  expect(infer(code)).toEqual({ status: "inferred", source });
});

it("inlines a Number update into a loop test", () => {
  expect(
    infer([
      0x10,
      8,
      0,
      0,
      0x09,
      ...trace,
      0x92,
      1,
      0xd1,
      0x24,
      5,
      0x15,
      239,
      255,
      255,
    ]),
  ).toEqual({
    status: "inferred",
    source: 'while (((arg1 = (Number(arg1) + 1)) < 5)) {\n  trace("hello");\n}',
  });
});

it.each([0x75, 0x84])(
  "keeps the old value on a converted postfix return %#",
  (op) => {
    expect(infer([0xd1, 0x94, 1, op, 0x48])).toEqual({
      status: "inferred",
      source:
        "var saved1 = arg1;\narg1 = (Number(arg1) - 1);\nreturn Number(saved1);",
    });
  },
);

it("rejects a register beyond the method's locals", () => {
  expect(infer([0x94, 2])).toEqual({ status: "malformed", offset: 0 });
});

it.each([
  [0x92, 0],
  [0xd1, 0x92, 1, 0xd0, 0x48],
])("declines an invalid target or a different reload %#", (...code) => {
  expect(infer(code)).toMatchObject({ status: "unsupported" });
});

it.each([
  [0x92, 1],
  [0xd1, 0x93, 0x48],
])("declines a parameter that shadows Number %#", (...code) => {
  const abc = inspectAbc(
    traceAbc([...code, 0x47], {
      locals: 2,
      signature: [1, 0, 0, 0, 0x80, 1],
      constantPool: [1, 1, 1, 2, 6, ...Buffer.from("Number"), 1, 1, 1],
    }),
    new Budget(4096),
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  expect(abc.methods[0]!.reconstruction).toMatchObject({
    status: "unsupported",
  });
});
