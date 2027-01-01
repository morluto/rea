import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const read = (code: number[]) => {
  const abc = inspectAbc(traceAbc(code), new Budget(4096));
  if (abc.status !== "decoded") return abc;
  return abc.methods[0]!.reconstruction;
};

it("skips a local debug record before the returned value", () => {
  expect(read([0xef, 1, 2, 3, 0xac, 0x02, 0x24, 7, 0x48])).toEqual({
    status: "inferred",
    source: "return 7;",
  });
});

it("keeps the statement after a debug record that names a register", () => {
  expect(read([0xef, 0, 0, 0, 0, 0x24, 1, 0x48])).toEqual({
    status: "inferred",
    source: "return 1;",
  });
});

it.each([0, 99])(
  "rejects a local debug record with string index %i",
  (name) => {
    expect(read([0xef, 1, name, 0, 0, 0x24, 1, 0x48])).toEqual({
      status: "malformed",
      offset: 3,
    });
  },
);
