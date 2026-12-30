import { expect, it } from "vitest";
import { sessionOutputSchemas } from "./toolOutputSchemaGroups.js";
import { openBinaryInputSchema } from "./sessionLifecycleInputs.js";

const dol = { path: "/tmp/game.dol", format: "gamecube-dol" };
const entry_point = "0x80003100";

it("allows an entry point but takes the architecture from the DOL header", () => {
  expect(openBinaryInputSchema.parse({ ...dol, entry_point })).toMatchObject({
    ...dol,
    entry_point,
  });
  expect(
    openBinaryInputSchema.safeParse({ ...dol, architecture: "x86" }),
  ).toMatchObject({
    success: false,
    error: {
      issues: [
        {
          path: ["architecture"],
          message: expect.stringContaining(
            "takes its architecture from the DOL header",
          ),
        },
      ],
    },
  });
});

it("requires the header entry point in the open_binary DOL result", () => {
  const schema = sessionOutputSchemas.open_binary;
  const result = {
    ...dol,
    kind: "executable",
    sha256: "a".repeat(64),
    architecture: "powerpc",
  };
  expect(schema.safeParse({ result }).success).toBe(false);
  expect(
    schema.parse({ result: { ...result, entry_point } }).result,
  ).toMatchObject({ entry_point });
});
