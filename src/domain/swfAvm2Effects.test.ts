import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
const infer = (code: readonly number[], exceptions = [0]) => {
  const abc = inspectAbc(
    traceAbc(code, {
      signature: [2, 0, 0, 0, 0, 0],
      locals: 3,
      maxStack: 3,
      exceptions,
    }),
    new Budget(4096),
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!.reconstruction;
};
it.each([
  [[0xd1, 0x03], "throw arg1;"],
  [
    [0xd1, 0x1b, 8, 0, 0, 0, 10, 0, 0, 0xd2, 3, 0x24, 3, 0x48],
    "switch (arg1) {\n  default:\n    throw arg2;\n  case 0:\n    return 3;\n}",
  ],
  [[0x2c, 2, 0x03, 0x47], 'throw "hello";'],
  [[0x60, 1, 0xd1, 0x46, 1, 1, 0x82, 3, 0x47], "throw (trace).trace(arg1);"],
  [
    [0xd1, 0x12, 2, 0, 0, 0xd2, 3, 0x24, 3, 0x48],
    "if (arg1) {\n  throw arg2;\n}\nreturn 3;",
  ],
  [
    [0xd1, 0x12, 7, 0, 0, 0x24, 2, 0x48, 0x10, 2, 0, 0, 0xd2, 3, 0x47],
    "if (arg1) {\n  return 2;\n}\nthrow arg2;",
  ],
  [
    [0xd1, 0x12, 6, 0, 0, 0xd2, 3, 0x10, 3, 0, 0, 0x24, 2, 0x48],
    "if (arg1) {\n  throw arg2;\n}\nreturn 2;",
  ],
  [[0x5d, 1, 0xd1, 0x46, 1, 1, 0x29, 0x47], "trace(arg1);"],
  [[0xd0, 0x46, 1, 0, 0x82, 0x29, 0xd1, 0x48], "(this).trace();\nreturn arg1;"],
  [[0xd1, 0x66, 1, 0x29, 0x47], "void ((arg1).trace);"],
  [[0x55, 0, 0x29, 0x47], "void ({});"],
  [
    [
      0xd1, 0x24, 0, 0x0e, 17, 0, 0, 0xd2, 0x24, 0, 0x0e, 7, 0, 0, 0x24, 1,
      0x48, 0x10, 3, 0, 0, 0x24, 2, 0x48, 0x24, 3, 0x48,
    ],
    "if ((arg1 > 0)) {\n  if ((arg2 > 0)) {\n    return 1;\n  }\n  return 2;\n}\nreturn 3;",
  ],
] as const)(
  "retains side effects and terminal statements in %j",
  (code, source) => {
    expect(infer(code)).toEqual({ status: "inferred", source });
  },
);
it.each([
  [[0x03], "malformed"],
  [[0x29, 0x47], "malformed"],
  [[0xd1, 0xd2, 3], "unsupported"],
  [[0xd1, 0xd2, 0x29, 0x48], "unsupported"],
  [[0xd1, 3, 0x02, 0x47], "unsupported"],
  [[0xd1, 3, 0xd2, 0x48], "unsupported"],
  [[0x5d, 1, 3], "unsupported"],
  [[0x5d, 1, 0x29, 0x47], "unsupported"],
  [
    [0xd1, 0x12, 7, 0, 0, 0x24, 2, 0x48, 0x10, 1, 0, 0, 0xd2, 3, 0x47],
    "unsupported",
  ],
] as const)(
  "leaves inconsistent stack and branch state opaque %#",
  (code, status) => {
    expect(infer(code)).toMatchObject({ status });
  },
);
it("does not fold a protected throw into an unconditional exit", () => {
  expect(infer([0xd1, 3, 0x47], [1, 0, 2, 2, 0, 0])).toEqual({
    status: "unsupported",
    offset: 2,
  });
});
