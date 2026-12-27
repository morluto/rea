import { expect, it } from "vitest";
import { batchDecompileResultSchema } from "./batchDecompile.js";

const item = {
  address: "0x1000",
  procedure: { status: "resolved", address: "0x1000", name: null },
  status: "ok",
  pseudocode: "code",
} as const;

it("preserves an unknown remainder for historical batch results", () => {
  expect(
    batchDecompileResultSchema.parse({
      items: [item],
      total: 1,
      succeeded: 1,
      failed: 0,
    }),
  ).toMatchObject({ total: 1, remaining: null });
});

it.each([
  { items: [item], total: 3, succeeded: 1, failed: 1, remaining: 2 },
  { items: [item], total: 3, succeeded: 1, failed: 0, remaining: 1 },
  { items: [item], total: 1, succeeded: 1, failed: 0, remaining: 2 },
])("rejects batch counts that do not account for every address", (result) => {
  expect(batchDecompileResultSchema.safeParse(result).success).toBe(false);
});

it("accepts a partial batch whose counts account for every address", () => {
  expect(
    batchDecompileResultSchema.safeParse({
      items: [item],
      total: 3,
      succeeded: 1,
      failed: 0,
      remaining: 2,
    }).success,
  ).toBe(true);
});
