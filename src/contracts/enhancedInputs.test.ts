import { expect, it } from "vitest";
import { enhancedInputSchemas } from "./enhancedInputs.js";
import { examplesFor } from "./toolContractHelpers.js";

it("requires at least one non-empty address in batch_decompile", () => {
  const schema = enhancedInputSchemas.batch_decompile;
  for (const input of [{}, { addresses: [] }, { addresses: [""] }])
    expect(schema.safeParse(input).success, JSON.stringify(input)).toBe(false);

  const request = { addresses: ["0x1000"] };
  expect(schema.parse(request)).toEqual(request);
  expect(examplesFor("batch_decompile", schema)).toEqual([
    { title: "Example batch decompile request", input: request },
  ]);
});
