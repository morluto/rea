import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const infer = (opcodes: number[]) => {
  const abc = inspectAbc(traceAbc([...opcodes, 0x48]), new Budget(4096));
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]?.reconstruction;
};

it.each([
  [0xc5, "add_i"],
  [0xc6, "subtract_i"],
  [0xc7, "multiply_i"],
] as const)(
  "keeps signed operands and the result of integer opcode %i",
  (code, operator) => {
    expect(infer([0x24, 255, 0x24, 4, code])).toEqual({
      status: "inferred",
      source: `return AVM2.${operator}(-1, 4);`,
    });
  },
);

it.each([
  [0xc5, "add_i"],
  [0xc6, "subtract_i"],
  [0xc7, "multiply_i"],
] as const)(
  "evaluates the right-hand call before opcode %i converts either argument",
  (op, name) => {
    expect(infer([0x60, 1, 0x5d, 1, 0x46, 1, 0, op])).toEqual({
      status: "inferred",
      source: `return AVM2.${name}(trace, trace());`,
    });
  },
);

it.each([
  [0xc0, "int(int(4) + 1)"],
  [0xc1, "int(int(4) - 1)"],
  [0xc4, "int(-int(4))"],
  [0x73, "int(4)"],
] as const)("shows the coercion for unary integer opcode %i", (code, value) => {
  expect(infer([0x24, 4, code])).toEqual({
    status: "inferred",
    source: `return ${value};`,
  });
});

it("preserves cast order and reads each operand once", () => {
  const call = [0x5d, 1, 0x46, 1, 0];
  expect(infer([...call, 0x24, 7, 0xc6, 0x24, 3, 0xa0])).toEqual({
    status: "inferred",
    source: "return (AVM2.subtract_i(trace(), 7) + 3);",
  });
});

it.each([0xc0, 0xc1, 0xc4, 0xc5, 0xc6, 0xc7, 0x73])(
  "reports underflow at opcode %i",
  (op) => {
    expect(infer([op])).toEqual({ status: "malformed", offset: 0 });
  },
);

it.each([0xc2, 0xc3])(
  "does not mistake a local register update for unary arithmetic (%i)",
  (op) => {
    expect(infer([0x24, 4, op, 0])).toEqual({
      status: "unsupported",
      offset: 2,
    });
  },
);

it("refuses unresolved property placeholders as integer operands", () => {
  expect(infer([0x5d, 1, 0x24, 2, 0xc5])).toEqual({
    status: "unsupported",
    offset: 4,
  });
});
