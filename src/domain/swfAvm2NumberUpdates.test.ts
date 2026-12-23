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
