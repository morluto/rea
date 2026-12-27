import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const read = (bytes: Buffer) => inspectAbc(bytes, new Budget(4096));

it("accepts the native 0x20 ABC method flag and lists the method without a body", () => {
  const bytes = traceAbc([0x47], {
    withClass: true,
    signature: [0, 0, 0, 0x20],
    bodyIndex: 1,
  });
  const abc = read(bytes);
  if (abc.status !== "decoded") throw new Error(abc.status);
  expect(abc.method_count).toBe(3);
  expect(abc.methods_without_bodies?.[0]).toMatchObject({ method_index: 0 });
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
