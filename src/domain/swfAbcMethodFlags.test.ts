import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const read = (bytes: Buffer) => inspectAbc(bytes, new Budget(4096));

it("rejects an ABC method that sets the reserved 0x20 flag bit", () => {
  const bytes = traceAbc([0x47], { signature: [0, 0, 0, 0x20] });
  expect(read(bytes)).toMatchObject({ status: "malformed" });
});

it("still decodes the same method when the reserved bit is clear", () => {
  const bytes = traceAbc([0x47], { signature: [0, 0, 0, 0] });
  expect(read(bytes)).toMatchObject({ status: "decoded", method_count: 1 });
});

it("keeps accepting the documented activation and parameter-name flags", () => {
  const bytes = traceAbc([0x47], {
    signature: [0, 0, 0, 0x82],
  });
  expect(read(bytes)).toMatchObject({ status: "decoded", method_count: 1 });
});
