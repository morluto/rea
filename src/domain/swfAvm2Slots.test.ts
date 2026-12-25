import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const infer = (code: readonly number[]) => {
  const abc = inspectAbc(
    traceAbc(code, {
      signature: [1, 0, 0, 0, 0],
      locals: 2,
      maxStack: 2,
    }),
    new Budget(4096),
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]?.reconstruction;
};

it("reads a class slot through its ABC index", () => {
  expect(infer([0xd1, 0x6c, 1, 0x48])).toEqual({
    status: "inferred",
    source: "return AVM2.getslot(arg1, 1);",
  });
});
it("keeps the receiver and value order of a slot write", () => {
  expect(infer([0xd1, 0xd0, 0x6d, 1, 0x47])).toEqual({
    status: "inferred",
    source: "AVM2.setslot(arg1, 1, this);",
  });
});
it.each([
  [[0xd1, 0x6c, 0, 0x48], "malformed", 1],
  [[0x6c, 1, 0x48], "malformed", 0],
  [[0xd1, 0x6d, 1, 0x47], "malformed", 1],
] as const)("rejects an incomplete slot access %#", (code, status, offset) => {
  expect(infer(code)).toEqual({ status, offset });
});
