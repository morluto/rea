import { expect, it, onTestFinished, vi } from "vitest";
import { openBinaryInputSchema } from "../../src/contracts/sessionLifecycleInputs.js";

it("validates the example only on first advertisement", async () => {
  const parse = vi.spyOn(openBinaryInputSchema, "parse");
  onTestFinished(() => {
    parse.mockRestore();
  });
  const { toolContract } = await import("../../src/contracts/toolContracts.js");
  const { advertisedInputExamples } =
    await import("../../src/contracts/advertisedInputExamples.js");
  const open = toolContract("open_binary");
  expect(parse).not.toHaveBeenCalled();
  const [example] = advertisedInputExamples(open);
  expect(example).toMatchObject({ path: expect.any(String) });
  expect(advertisedInputExamples(open)).toEqual([example]);
  expect(parse).toHaveBeenCalledTimes(1);
});
