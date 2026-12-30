import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";

import {
  ADVERTISED_DESCRIPTION_MAX_CHARACTERS,
  ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
  hasAdvertisedInputDialectViolation,
} from "./advertisedDialect.js";
import { compactAdvertisedInputSchema } from "./compactInputSchema.js";
import { reduceToShallowProperties } from "./compactJsonSchema.js";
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

it.each(["anyOf", "oneOf"] as const)(
  "uses the declared type of a %s reference sibling in an open input group",
  (keyword) => {
    for (const text of [{ minLength: 1 }, true]) {
      const schema = {
        $defs: { text },
        [keyword]: [
          {
            type: "object",
            properties: { x: { $ref: "#/$defs/text", type: "string" } },
            required: ["x"],
          },
          {
            type: "object",
            properties: { b: { type: "number" } },
            required: ["b"],
            additionalProperties: false,
          },
        ],
      };
      const validate = schemaValidator();
      const compact = compactAdvertisedInputSchema(
        presentInputJsonSchema(schema, () => undefined),
        350,
      );
      expect(compact.schema.properties).toEqual({ x: { type: "string" } });
      expect(compact.guidance).toContainEqual(
        expect.stringContaining("Provide a complete input group: x; b."),
      );
      for (const value of [
        { x: "ok" },
        { b: 3 },
        { x: "ok", b: "accepted by the open branch" },
      ]) {
        expect(validate(schema, value)).toBe(true);
        expect(validate(compact.schema, value)).toBe(true);
      }
    }
  },
);
it.each(["anyOf", "oneOf"] as const)(
  "retains shallow %s fields and guidance across the expansion limit",
  (keyword) => {
    const validate = schemaValidator();
    for (const size of [1, 14 * 1024]) {
      const schema = {
        $id: "https://example.test/root.json",
        $defs: {
          item: { type: "boolean" },
          sub: {
            $id: "sub.json",
            $defs: {
              item: { type: "string" },
              args: {
                type: "object",
                properties: {
                  a: { type: "array", items: { $ref: "#/$defs/item" } },
                  data: {
                    type: "object",
                    properties: { payload: { const: "x".repeat(size) } },
                  },
                },
                required: ["a"],
                additionalProperties: false,
              },
            },
          },
        },
        [keyword]: [
          { $ref: "sub.json#/$defs/args" },
          {
            type: "object",
            properties: { b: { type: "number" } },
            required: ["b"],
            additionalProperties: false,
          },
        ],
        [keyword === "oneOf" ? "anyOf" : "oneOf"]: [{}],
      };
      const full = presentInputJsonSchema(schema, () => undefined);
      expect(full).toHaveProperty("anyOf");
      expect(full).toHaveProperty("oneOf");
      const compact = compactAdvertisedInputSchema(full, 350);
      expect(compact.schema.properties).toEqual({
        a: { type: "array", items: { type: "string" } },
        data: { type: "object" },
        b: { type: "number" },
      });
      expect(compact.guidance).toContainEqual(
        expect.stringContaining(
          "Provide a complete input group: a + [data]; b.",
        ),
      );
      expect(hasAdvertisedInputDialectViolation(compact.schema)).toBe(false);
      expect(
        Buffer.byteLength(JSON.stringify(compact.schema)),
      ).toBeLessThanOrEqual(350);
      for (const value of [
        { a: ["hi"] },
        { b: 4 },
        { a: [true] },
        { a: [1] },
        {},
      ]) {
        const allowed = validate(schema, value);
        expect(validate(full, value)).toBe(allowed);
        if (allowed) expect(validate(compact.schema, value)).toBe(true);
      }
    }
  },
);

it("leaves ignored Draft 7 reference siblings out of shallow type restrictions", () => {
  const schema = {
    $schema: "http://json-schema.org/draft-07/schema#",
    definitions: { anything: {} },
    anyOf: [
      {
        type: "object",
        properties: { x: { $ref: "#/definitions/anything", type: "string" } },
        required: ["x"],
      },
      {
        type: "object",
        properties: { b: { type: "number" } },
        required: ["b"],
        additionalProperties: false,
      },
    ],
  };
  const { schema: small } = compactAdvertisedInputSchema(schema, 350);
  expect(small.properties).toEqual({});
  expect(schemaValidator()(small, { x: 12 })).toBe(true);
});

it.each(["if", "then", "else"] as const)(
  "retains the resource owned by %s when a discriminator was requested",
  (keyword) => {
    const clause = { $id: "sub.json", type: "string" };
    const branch = (mode: string, required: string[]) => ({
      type: "object",
      properties: { mode: { const: mode }, x: { $ref: "sub.json" } },
      required,
      additionalProperties: false,
    });
    const canonical = {
      ...(keyword === "if" ? {} : { if: keyword === "else" }),
      [keyword]: clause,
      anyOf: [branch("advanced", ["mode", "x"]), branch("basic", ["x"])],
    };
    const schema = presentInputJsonSchema(canonical, () => undefined, {
      rootDiscriminator: "mode",
    });
    const validate = schemaValidator();
    for (const value of [
      { x: "text" },
      { x: 4 },
      { mode: "advanced", x: "ok" },
      { mode: "advanced", x: 4 },
      { mode: "basic", x: "ok" },
      { mode: "other", x: "ok" },
      {},
    ]) {
      expect(validate(schema, value)).toBe(validate(canonical, value));
    }
  },
);

it.each(["", "dir/"])(
  "keeps aliases relative to their embedded resource under %j",
  (directory) => {
    const canonical = {
      type: "object",
      properties: {
        a: { $ref: directory + "sub.json#/$defs/alias" },
        b: { $ref: directory + "sub.json#/$defs/other" },
      },
      $defs: {
        sub: {
          $id: directory + "sub.json",
          $defs: {
            alias: { $ref: "sub.json#/$defs/leaf" },
            other: { $ref: "./other.json#/$defs/leaf" },
            leaf: { type: "string" },
          },
        },
        other: {
          $id: directory + "other.json",
          $defs: { leaf: { type: "number" } },
        },
        leaf: { type: "boolean" },
      },
    };
    const schema = presentInputJsonSchema(canonical, () => undefined);
    const small = compactAdvertisedInputSchema(schema, 5000).schema;
    expect(small).toMatchObject({
      properties: { a: { type: "string" }, b: { type: "number" } },
    });
    const validate = schemaValidator();
    for (const value of [
      { a: "valid", b: 1 },
      { a: 3 },
      { b: "invalid" },
      { a: true },
      {},
    ]) {
      expect(validate(small, value)).toBe(validate(canonical, value));
    }
  },
);

it("keeps relative, parent and root paths distinct without an absolute document ID", () => {
  const ids = ["sub.json", "../sub.json", "/sub.json"];
  const types = ["string", "number", "boolean"];
  const canonical = {
    type: "object",
    properties: Object.fromEntries(ids.map((id) => [id, { $ref: id }])),
    $defs: Object.fromEntries(
      ids.map((id, index) => [id, { $id: id, type: types[index] }]),
    ),
  };
  expect(reduceToShallowProperties(canonical, "")).toMatchObject({
    properties: Object.fromEntries(
      ids.map((id, index) => [id, { type: types[index] }]),
    ),
  });
  const { schema } = compactAdvertisedInputSchema(
    {
      ...canonical,
      properties: {
        ...canonical.properties,
        ...Object.fromEntries(
          ids.map((id, i) => ["field" + String(i), { $ref: id }]),
        ),
      },
    },
    5000,
  );
  expect(hasAdvertisedInputDialectViolation(schema)).toBe(false);
  expect(schema.properties).toEqual(
    Object.fromEntries(types.map((type, i) => ["field" + String(i), { type }])),
  );
});

it.each(["oneOf", "anyOf"] as const)(
  "preserves finite reference chains in an open %s input group",
  (keyword) => {
    for (const length of [1, 8, 9, 64]) {
      const link = (i: number) => ({ $ref: `#/$defs/a${i}` });
      const schema = {
        $defs: Object.fromEntries(
          Array.from({ length }, (_, i) => [
            `a${i}`,
            i + 1 === length ? { type: "string" } : link(i + 1),
          ]),
        ),
        [keyword]: [
          { type: "object", properties: { x: link(0) }, required: ["x"] },
          {
            type: "object",
            properties: { b: { type: "number" } },
            required: ["b"],
            additionalProperties: false,
          },
        ],
      };
      const compact = compactAdvertisedInputSchema(
        presentInputJsonSchema(schema, () => undefined),
        350,
      );
      expect(compact.schema.properties).toEqual({ x: { type: "string" } });
      expect(compact.guidance).toContainEqual(
        expect.stringContaining("Provide a complete input group: x; b."),
      );
      const validate = schemaValidator();
      for (const data of [{ x: "ok" }, { b: 1 }, { x: "v", b: false }]) {
        expect(validate(schema, data)).toBe(true);
        expect(validate(compact.schema, data)).toBe(true);
      }
    }
  },
);
it("keeps independent fields when a group has a cycle of references", () => {
  const schema = {
    $defs: { a: { $ref: "#/$defs/b" }, b: { $ref: "#/$defs/a" } },
    anyOf: [
      {
        type: "object",
        properties: { x: { $ref: "#/$defs/a" }, y: { type: "number" } },
        required: ["y"],
      },
      {
        type: "object",
        properties: { b: { type: "string" } },
        required: ["b"],
        additionalProperties: false,
      },
    ],
  };
  const compact = compactAdvertisedInputSchema(
    presentInputJsonSchema(schema, () => undefined),
    350,
  );
  expect(compact.schema.properties).toMatchObject({ y: { type: "number" } });
  expect(JSON.stringify(compact.schema)).not.toContain("$ref");
});

it.each(["anyOf", "oneOf"] as const)(
  "keeps %s item summaries valid when a field has no portable element type",
  (keyword) => {
    const exact = { type: "array", items: { type: "number" } };
    for (const array of [
      { type: "array" },
      { type: "array", items: {} },
      {
        type: "array",
        prefixItems: [{ type: "integer" }],
        items: { type: "string" },
      },
      { type: "array", items: { type: "array", items: {} } },
      exact,
    ]) {
      const schema = {
        [keyword]: [
          {
            type: "object",
            properties: { a: array, x: { type: "string" } },
            required: ["a", "x"],
          },
          {
            type: "object",
            properties: { b: { type: "integer" } },
            required: ["b"],
            additionalProperties: false,
          },
        ],
      };
      const { schema: compact, guidance } = compactAdvertisedInputSchema(
        schema,
        5000,
      );
      expect(hasAdvertisedInputDialectViolation(compact)).toBe(false);
      expect(compact).toMatchObject({ properties: { x: { type: "string" } } });
      if (array === exact)
        expect(compact).toMatchObject({ properties: { a: array } });
      expect(guidance).toContainEqual(
        expect.stringContaining("Provide a complete input group: a + x; b."),
      );
      const validate = schemaValidator();
      for (const value of [
        { a: [], x: "text" },
        { a: [1, "tail"], x: "text" },
        { a: [[]], x: "text" },
        { a: [null], x: "text" },
        { b: 1 },
      ]) {
        if (validate(schema, value))
          expect(validate(compact, value)).toBe(true);
      }
    }
  },
);
it.each(["oneOf", "anyOf"] as const)(
  "does not copy inline resources into synthesized %s discriminator constraints",
  (keyword) => {
    const validate = schemaValidator();
    for (const nested of [false, true]) {
      const item = { $id: "sub.json", type: "string", default: "blue" };
      const schema = {
        $id: "https://example.test/root.json",
        [keyword]: [
          {
            type: "object",
            properties: {
              mode: { const: "select" },
              a: nested ? { type: "array", items: item } : item,
              b: { $ref: "sub.json" },
            },
            required: ["mode", "b"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: {
              mode: { const: "fallback" },
              b: { $ref: "sub.json" },
            },
            required: ["b"],
            additionalProperties: false,
          },
        ],
      };
      const projected = presentInputJsonSchema(schema, () => undefined, {
        rootDiscriminator: "mode",
      });
      expect(projected).toHaveProperty(keyword);
      const compact = compactAdvertisedInputSchema(projected, 5000).schema;
      expect(compact).toMatchObject({ properties: { b: { type: "string" } } });
      for (const value of [
        { b: "ok" },
        { b: 1 },
        { mode: "select", b: "ok", a: nested ? ["x"] : "x" },
        { mode: "select", b: "ok", a: 1 },
        { mode: "other", b: "text" },
      ]) {
        const valid = validate(schema, value);
        expect(validate(projected, value)).toBe(valid);
        if (valid) expect(validate(compact, value)).toBe(true);
      }
    }
  },
);

it.each(["anyOf", "oneOf"] as const)(
  "preserves typed array fields when shortening %s branch descriptions",
  (keyword) => {
    const validate = schemaValidator();
    const prefix = "a".repeat(ADVERTISED_DESCRIPTION_MAX_CHARACTERS - 2);
    const exact = prefix + "😀";
    const items = { type: "number" };
    for (const description of [exact, exact + "x", exact.repeat(8)]) {
      const schema = {
        [keyword]: [
          {
            type: "object",
            properties: { values: { type: "array", items, description } },
            required: ["values"],
          },
          {
            type: "object",
            properties: { name: { type: "string" } },
            required: ["name"],
            additionalProperties: false,
          },
        ],
      };
      const { schema: compact, guidance } = compactAdvertisedInputSchema(
        schema,
        5000,
      );
      expect(compact).toMatchObject({
        properties: {
          values: {
            type: "array",
            items,
            description: description === exact ? exact : prefix + "…",
          },
        },
      });
      expect(hasAdvertisedInputDialectViolation(compact)).toBe(false);
      expect(guidance).toContainEqual(
        expect.stringContaining(
          "Provide a complete input group: values; name.",
        ),
      );
      for (const input of [{ values: [] }, { values: [1.5] }, { name: "x" }]) {
        expect(validate(schema, input)).toBe(true);
        expect(validate(compact, input)).toBe(true);
      }
      expect(validate(compact, { values: ["x"] })).toBe(false);
    }
  },
);

it.each(["anyOf", "oneOf"] as const)(
  "keeps %s fields and group guidance when their descriptions exceed the whole budget",
  (keyword) => {
    const validate = schemaValidator();
    const fields = Array.from({ length: 5 }, (_, i) => "values" + String(i));
    const items = { type: "number" };
    for (const text of ["a", "😀"]) {
      const description = text.repeat(2000);
      const alternatives = [
        {
          type: "object",
          properties: {
            x: { type: "string" },
            ...Object.fromEntries(
              fields.map((name) => [
                name,
                { type: "array", items, description },
              ]),
            ),
          },
          required: ["x"],
        },
        {
          type: "object",
          properties: { name: { type: "string" } },
          required: ["name"],
          additionalProperties: false,
        },
      ];
      const schema = { [keyword]: alternatives };
      const { schema: compact, guidance } = compactAdvertisedInputSchema(
        schema,
        ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
      );
      expect(compact).toMatchObject({
        properties: {
          x: { type: "string" },
          ...Object.fromEntries(
            fields.map((name) => [name, { type: "array", items }]),
          ),
        },
      });
      expect(compact.properties).not.toHaveProperty("name");
      expect(guidance).toContainEqual(
        expect.stringContaining(
          "Provide a complete input group: x + [values0] + [values1] + [values2] + [values3] + [values4]; name.",
        ),
      );
      expect(
        Buffer.byteLength(JSON.stringify(compact), "utf8"),
      ).toBeLessThanOrEqual(ADVERTISED_INPUT_SCHEMA_MAX_BYTES);
      expect(hasAdvertisedInputDialectViolation(compact)).toBe(false);
      for (const valid of [
        { x: "x", values0: [1.5], name: 7 },
        { name: "other" },
      ]) {
        expect(validate(schema, valid)).toBe(true);
        expect(validate(compact, valid)).toBe(true);
      }
      expect(validate(compact, { x: "x", values4: ["bad"] })).toBe(false);
    }
  },
);

it.each(["anyOf", "oneOf"] as const)(
  "matches %s selectors to canonical argument groups through scoped references",
  (keyword) => {
    const validate = schemaValidator();
    const modes = ["file", "url"];
    const schema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $defs: {
        modes: { type: "string", enum: modes },
        local: { $ref: "#/$defs/modes", enum: ["file", "other"] },
      },
      [keyword]: [
        {
          type: "object",
          properties: {
            mode: { $ref: "#/$defs/local" },
            path: { type: "string", description: "x".repeat(18_000) },
          },
          required: ["mode", "path"],
        },
        {
          type: "object",
          properties: {
            mode: { $ref: "#/$defs/modes", const: "url" },
            url: { type: "string" },
          },
          required: ["mode", "url"],
        },
      ],
    };
    const { schema: advertised, guidance } = compactAdvertisedInputSchema(
      schema,
      ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
    );
    expect(guidance).toContainEqual(
      expect.stringContaining(
        "Provide a complete input group: mode=file + path; mode=url + url.",
      ),
    );
    const accepted = [];
    for (const name of ["path", "url"]) {
      for (const mode of [...modes, "other"]) {
        const value = { mode, [name]: "value" };
        if (!validate(schema, value)) continue;
        accepted.push(value);
        expect(validate(advertised, value)).toBe(true);
      }
    }
    expect(accepted).toEqual([
      { mode: "file", path: "value" },
      { mode: "url", url: "value" },
    ]);
  },
);
