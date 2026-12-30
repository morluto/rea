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

it("follows chained descriptions inside an embedded resource scope", () => {
  const canonical = {
    $id: "https://example.test/root.json",
    type: "object",
    $defs: {
      leaf: { type: "string", description: "Root description." },
      sub: {
        $id: "sub.json",
        $defs: {
          leaf: { type: "string", description: "Embedded description." },
          alias: { $ref: "#/$defs/leaf" },
        },
      },
    },
    properties: {
      field: { $ref: "sub.json#/$defs/alias" },
    },
  };
  const presented = presentInputJsonSchema(canonical, () => undefined);
  expect(presented).toHaveProperty(
    ["properties", "field", "description"],
    "Embedded description.",
  );
});

it("does not flatten a root union branch defined inside an embedded resource", () => {
  const canonical = {
    $id: "https://example.test/root.json",
    $defs: {
      sub: {
        $id: "sub.json",
        $defs: {
          leaf: { type: "string" },
          branch: {
            type: "object",
            properties: { a: { $ref: "#/$defs/leaf" } },
            required: ["a"],
            additionalProperties: false,
          },
        },
      },
    },
    anyOf: [
      { $ref: "sub.json#/$defs/branch" },
      {
        type: "object",
        properties: { b: { type: "number" } },
        required: ["b"],
        additionalProperties: false,
      },
    ],
  };
  const presented = presentInputJsonSchema(canonical, () => undefined);
  expect(presented).toHaveProperty("anyOf");
  const validate = schemaValidator();
  expect(validate(presented, { a: "ok" })).toBe(true);
  expect(validate(presented, { a: 123 })).toBe(false);
  expect(validate(presented, { b: 7 })).toBe(true);
  const reduced = compactAdvertisedInputSchema(presented, 5000);
  expect(reduced.schema).toMatchObject({
    properties: { a: { type: "string" }, b: { type: "number" } },
  });
  expect(reduced.guidance).toContainEqual(
    expect.stringContaining("Provide a complete input group: a; b."),
  );
  expect(validate(reduced.schema, { a: "ok" })).toBe(true);
  expect(validate(reduced.schema, { b: 7 })).toBe(true);
});

it("checks target resource scope when guarding root union flattening", () => {
  const referencingEmbeddedRoot = {
    $id: "https://example.test/root.json",
    $defs: {
      sub: {
        $id: "sub.json",
        type: "string",
      },
    },
    anyOf: [
      {
        type: "object",
        properties: { a: { $ref: "sub.json" } },
        required: ["a"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { b: { type: "number" } },
        required: ["b"],
        additionalProperties: false,
      },
    ],
  };
  const flattened = presentInputJsonSchema(
    referencingEmbeddedRoot,
    () => undefined,
  );
  expect(flattened).not.toHaveProperty("anyOf");
  const validate = schemaValidator();
  expect(validate(flattened, { a: "ok" })).toBe(true);
  expect(validate(flattened, { a: 1 })).toBe(false);

  const embeddedReferencingRootUnion = {
    $id: "https://example.test/root.json",
    $defs: {
      sub: {
        $id: "sub.json",
        type: "object",
        properties: {
          nested: { $ref: "https://example.test/root.json#/anyOf/1" },
        },
        required: ["nested"],
      },
    },
    anyOf: [
      {
        type: "object",
        properties: { wrapper: { $ref: "sub.json" } },
        required: ["wrapper"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { b: { type: "number" } },
        required: ["b"],
        additionalProperties: false,
      },
    ],
  };
  const preserved = presentInputJsonSchema(
    embeddedReferencingRootUnion,
    () => undefined,
  );
  expect(preserved).toHaveProperty("anyOf");
  expect(validate(preserved, { wrapper: { nested: { b: 7 } } })).toBe(true);
  expect(validate(preserved, { wrapper: { nested: { b: "x" } } })).toBe(false);
});

it.each(["defs-first", "union-first"] as const)(
  "preserves root unions when a chained embedded reference follows %s key order",
  (order) => {
    const defs = {
      sub: {
        $id: "sub.json",
        anyOf: [
          {
            default: {
              $ref: "https://example.test/root.json#/anyOf/1",
            },
          },
        ],
      },
    };
    const anyOf = [
      {
        type: "object",
        properties: { a: { $ref: "sub.json#/anyOf/0/default" } },
        required: ["a"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { b: { type: "number" } },
        required: ["b"],
        additionalProperties: false,
      },
    ];
    const canonical =
      order === "defs-first"
        ? { $id: "https://example.test/root.json", $defs: defs, anyOf }
        : { $id: "https://example.test/root.json", anyOf, $defs: defs };
    const presented = presentInputJsonSchema(canonical, () => undefined);
    expect(presented).toHaveProperty("anyOf");
    const validate = schemaValidator();
    expect(validate(presented, { a: { b: 7 } })).toBe(true);
    expect(validate(presented, { a: { b: "x" } })).toBe(false);
    expect(validate(presented, { b: 7 })).toBe(true);
  },
);

it.each(["with-root-id", "relative-only"] as const)(
  "does not drop branch-owned embedded resources when flattening root unions (%s)",
  (mode) => {
    const canonical = {
      ...(mode === "with-root-id"
        ? { $id: "https://example.test/root.json" }
        : {}),
      anyOf: [
        {
          type: "object",
          $defs: {
            sub: { $id: "sub.json", type: "string" },
          },
          properties: { a: { $ref: "sub.json" } },
          required: ["a"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: { b: { type: "number" } },
          required: ["b"],
          additionalProperties: false,
        },
      ],
    };
    const presented = presentInputJsonSchema(canonical, () => undefined);
    expect(presented).toHaveProperty("anyOf");
    const validate = schemaValidator();
    expect(validate(presented, { a: "ok" })).toBe(true);
    expect(validate(presented, { a: 123 })).toBe(false);
    expect(validate(presented, { b: 7 })).toBe(true);
  },
);

it.each(["anyOf", "oneOf"])(
  "preserves referenced root additionalProperties when flattening %s would replace it",
  (keyword) => {
    for (const [additionalProperties, ref] of [
      [{ $id: "sub.json", type: "string" }, "sub.json"],
      [{ type: "string" }, "#/additionalProperties"],
      [true, "#/additionalProperties"],
    ] as const) {
      const canonical = {
        $id: "https://example.test/root.json",
        additionalProperties,
        [keyword]: [
          {
            type: "object",
            properties: { a: { $ref: ref } },
            required: ["a"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: { b: { type: "number" } },
            required: ["b"],
            additionalProperties: false,
          },
        ],
      };
      const presented = presentInputJsonSchema(canonical, () => undefined);
      expect(presented).toHaveProperty(keyword);
      const validate = schemaValidator();
      for (const input of [{ a: "ok" }, { a: false }, { b: 7 }, { b: "x" }, {}])
        expect(validate(presented, input)).toBe(validate(canonical, input));
    }
  },
);

it.each(["anyOf", "oneOf"] as const)(
  "keeps a referenced %s branch's resource at exactly one location",
  (keyword) => {
    const field = { $id: "sub.json", type: "string", default: "blue" };
    for (const property of [field, { type: "array", items: field }]) {
      const canonical = {
        $id: "https://example.test/input.json",
        $defs: {
          branch: {
            type: "object",
            properties: { a: property },
            required: ["a"],
            additionalProperties: false,
          },
        },
        [keyword]: [
          { $ref: "#/$defs/branch" },
          {
            type: "object",
            properties: { b: { $ref: "sub.json" } },
            required: ["b"],
            additionalProperties: false,
          },
        ],
      };
      const schema = presentInputJsonSchema(canonical, () => undefined);
      expect(schema).toHaveProperty(keyword);
      const validate = schemaValidator();
      const small = compactAdvertisedInputSchema(schema, 5000).schema;
      expect(small).toMatchObject({ properties: { b: { type: "string" } } });
      for (const value of [
        { a: "ok" },
        { a: ["ok"] },
        { b: "ok" },
        { b: 1 },
        {},
      ]) {
        const allowed = validate(canonical, value);
        expect(validate(schema, value)).toBe(allowed);
        if (allowed) expect(validate(small, value)).toBe(true);
      }
    }
  },
);
it("preserves intersecting root unions when one declares a resource the other references", () => {
  const canonical = {
    $id: "https://example.test/input.json",
    anyOf: [
      {
        type: "object",
        properties: { a: { type: "number" } },
        required: ["a"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { b: { $ref: "sub.json" } },
        required: ["b"],
        additionalProperties: false,
      },
    ],
    oneOf: [
      {
        type: "object",
        properties: { owner: { $id: "sub.json", type: "string" } },
        required: ["owner"],
      },
      {},
    ],
  };
  const schema = presentInputJsonSchema(canonical, () => undefined);
  expect(schema).toHaveProperty("oneOf");
  expect(schema).toHaveProperty("anyOf");
  const validate = schemaValidator();
  for (const value of [
    { a: 7 },
    { b: "ok" },
    { b: false },
    { owner: "ok" },
    {},
  ])
    expect(validate(schema, value)).toBe(validate(canonical, value));
  expect(compactAdvertisedInputSchema(schema, 5000).schema).toMatchObject({
    properties: { b: { type: "string" } },
  });
});
it("keeps literal $id data from blocking presentation of a referenced branch", () => {
  const canonical = {
    $defs: {
      branch: {
        type: "object",
        properties: {
          a: { type: "object", default: { $id: "not-a-resource" } },
        },
        required: ["a"],
        additionalProperties: false,
      },
    },
    oneOf: [
      { $ref: "#/$defs/branch" },
      {
        type: "object",
        properties: { b: { type: "string" } },
        required: ["b"],
        additionalProperties: false,
      },
    ],
  };
  const schema = presentInputJsonSchema(canonical, () => undefined);
  expect(schema).not.toHaveProperty("oneOf");
  expect(schema).toMatchObject({
    properties: { a: { type: "object" }, b: { type: "string" } },
  });
});
