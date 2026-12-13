import { expect, it } from "vitest";
import { enhancedInputSchemas } from "./enhancedInputs.js";
import { examplesFor } from "./toolContractHelpers.js";

it("requires at least one non-empty address in batch_decompile", () => {
  expect(enhancedInputSchemas.batch_decompile.safeParse({}).success).toBe(
    false,
  );
  expect(
    enhancedInputSchemas.batch_decompile.safeParse({ addresses: [] }).success,
  ).toBe(false);
  expect(
    enhancedInputSchemas.batch_decompile.safeParse({ addresses: [""] }).success,
  ).toBe(false);
  expect(
    enhancedInputSchemas.batch_decompile.safeParse({ addresses: ["0x1000"] }),
  ).toEqual({
    success: true,
    data: { addresses: ["0x1000"] },
  });
  expect(
    examplesFor("batch_decompile", enhancedInputSchemas.batch_decompile),
  ).toEqual([
    {
      title: "Example batch decompile request",
      input: { addresses: ["0x1000"] },
    },
  ]);
});
