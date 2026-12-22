import { expect, it } from "vitest";
import { z } from "zod";

import { presentInputJsonSchema } from "./inputSchemaPresentation.js";
import { createMcpSchemaValidation } from "../../tests/fixtures/mcpSchemaValidation.js";

const presented = (schema: z.ZodType): Record<string, unknown> =>
  presentInputJsonSchema(
    z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>,
    () => undefined,
  );

it("keeps a presented object union from rejecting a value one branch accepts", () => {
  const input = z.union([
    z.object({ value: z.string() }),
    z.strictObject({ field: z.number() }),
  ]);
  const value = { value: "ok", field: "not a number" };
  expect(input.safeParse(value).success).toBe(true);
  const validation = createMcpSchemaValidation();
  try {
    expect(validation.assertions.validate(presented(input), value)).toBe(true);
  } finally {
    validation.clear();
  }
});

it("still merges a union whose branches are all strict objects", () => {
  const input = z.union([
    z.strictObject({ action: z.literal("list") }),
    z.strictObject({ action: z.literal("render"), workflow_id: z.string() }),
  ]);
  const schema = presented(input);
  expect(schema).toMatchObject({ type: "object" });
  expect(JSON.stringify(schema)).toContain("Provide a complete input group");
  const validation = createMcpSchemaValidation();
  try {
    expect(
      validation.assertions.validate(schema, {
        action: "render",
        workflow_id: "feature",
      }),
    ).toBe(true);
  } finally {
    validation.clear();
  }
});
