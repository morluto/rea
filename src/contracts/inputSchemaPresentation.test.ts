import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";

import {
  ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
  hasAdvertisedInputDialectViolation,
} from "./advertisedDialect.js";
import { compactAdvertisedInputSchema } from "./compactInputSchema.js";
import { presentInputJsonSchema } from "./inputSchemaPresentation.js";
import { createMcpSchemaValidation } from "../../tests/fixtures/mcpSchemaValidation.js";

const schemaValidator = () => {
  const validation = createMcpSchemaValidation();
  onTestFinished(validation.clear);
  return validation.assertions.validate;
};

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
  const validate = schemaValidator();
  const schema = presented(input);
  expect(validate(schema, value)).toBe(true);
  const compact = compactAdvertisedInputSchema(
    schema,
    ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
  );
  expect(compact.presentation).toBe("reduced");
  expect(compact.schema.properties).toEqual({ value: { type: "string" } });
  expect(compact.guidance.join(" ")).toContain(
    "Provide a complete input group: value; field.",
  );
  expect(hasAdvertisedInputDialectViolation(compact.schema)).toBe(false);
  expect(validate(compact.schema, value)).toBe(true);
  expect(validate(compact.schema, { field: 3 })).toBe(true);
});

it("keeps pattern-based branch inputs valid during presentation", () => {
  const canonical = {
    anyOf: [
      {
        type: "object",
        properties: { value: { type: "string" } },
        patternProperties: { "^field$": { type: "string" } },
        required: ["value"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { field: { type: "number" } },
        required: ["field"],
        additionalProperties: false,
      },
    ],
  };
  const value = { value: "ok", field: "pattern value" };
  const schema = presentInputJsonSchema(canonical, () => undefined);
  const validate = schemaValidator();
  expect(validate(canonical, value)).toBe(true);
  expect(validate(schema, value)).toBe(true);
  const compact = compactAdvertisedInputSchema(
    schema,
    ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
  );
  expect(compact.schema.properties).toEqual({ value: { type: "string" } });
  expect(compact.guidance.join(" ")).toContain("field");
  expect(validate(compact.schema, value)).toBe(true);
});

it("describes a shared parameter that cannot be typed safely during reduction", () => {
  const schema = presented(
    z.union([
      z.object({ field: z.array(z.string()) }),
      z.object({ field: z.array(z.number()) }),
    ]),
  );
  const compact = compactAdvertisedInputSchema(
    schema,
    ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
  );
  expect(compact.schema.properties).toEqual({});
  expect(compact.guidance.join(" ")).toContain(
    "Declared input parameters are field.",
  );
  expect(hasAdvertisedInputDialectViolation(compact.schema)).toBe(false);
});

it("still merges a union whose branches are all strict objects", () => {
  const input = z.union([
    z.strictObject({ action: z.literal("list") }),
    z.strictObject({ action: z.literal("render"), workflow_id: z.string() }),
  ]);
  const schema = presented(input);
  expect(schema).toMatchObject({ type: "object" });
  expect(JSON.stringify(schema)).toContain("Provide a complete input group");
  const validate = schemaValidator();
  expect(
    validate(schema, {
      action: "render",
      workflow_id: "feature",
    }),
  ).toBe(true);
});
