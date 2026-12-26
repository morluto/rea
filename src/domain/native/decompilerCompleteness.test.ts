import { expect, it } from "vitest";
import { decompilerCompletenessSchema } from "./decompilerCompleteness.js";

const clear = {
  status: "no-warnings-reported",
  provenance: "fixture-warning-observations",
  warning_count: 0,
  warnings: [],
  diagnostic: null,
  dropped_blocks: [],
  disassembly_available: true,
};

it("retains explicit warning coverage and rejects contradictory clear reports", () => {
  expect(decompilerCompletenessSchema.parse(clear)).toEqual(clear);
  for (const changed of [
    { warning_count: 1 },
    { warnings: ["A provider warning"], warning_count: 1 },
    { diagnostic: "Decompilation failed" },
  ]) {
    expect(
      decompilerCompletenessSchema.safeParse({ ...clear, ...changed }).success,
    ).toBe(false);
  }
});
