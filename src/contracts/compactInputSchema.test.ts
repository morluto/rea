import { describe, expect, it } from "vitest";

import {
  drafts,
  schemaBytes,
  validatorFor,
} from "./advertisedSchemaValidator.fixture.js";
import {
  ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
  advertisedInputDialectViolations,
  hasAdvertisedInputDialectViolation,
} from "./advertisedDialect.js";
import { compactAdvertisedInputSchema } from "./compactInputSchema.js";
import {
  pruneSchemaBeyondDepth,
  reduceToShallowProperties,
  schemaDepth,
  inlineWithinBudget,
  jsonValueSchema,
} from "./compactJsonSchema.js";
import { JsonSchemaReferences } from "./jsonSchemaReferences.js";

const compactAtAdvertisedBudget = (schema: Record<string, unknown>) =>
  compactAdvertisedInputSchema(schema, ADVERTISED_INPUT_SCHEMA_MAX_BYTES);

const ajv = validatorFor();
const schemaUri = (dialect: (typeof drafts)[number]) =>
  dialect === "draft-07"
    ? "http://json-schema.org/draft-07/schema#"
    : "https://json-schema.org/draft/2020-12/schema";

const checkExpansion = (
  dialect: (typeof drafts)[number],
  source: Record<string, unknown>,
  inputs: readonly unknown[],
) => {
  const { schema, presentation } = compactAtAdvertisedBudget(source);
  expect(presentation).toBe("inline");
  const serialized = JSON.stringify(schema);
  expect(serialized).not.toContain('"$ref":');
  expect(serialized).not.toContain('"$schema"');
  const canonical = validatorFor(dialect).compile(source);
  const advertised = validatorFor(dialect).compile(schema);
  for (const input of inputs)
    expect(advertised(input), JSON.stringify(input)).toBe(canonical(input));
};

const repeatedObservation = {
  type: "object",
  properties: {
    captured_url: { type: "string", minLength: 1 },
    captured_at: { type: "string", minLength: 1 },
    status_code: { type: "integer", minimum: 100, maximum: 599 },
    headers: {
      type: "object",
      additionalProperties: { type: "string" },
      minProperties: 1,
    },
    body_digest: { type: "string", minLength: 64, maxLength: 64 },
  },
  required: ["captured_url", "captured_at", "status_code"],
  additionalProperties: false,
} as const;

const annotatedSchema = {
  type: "object",
  description: "Root group guidance stays.",
  properties: {
    query: {
      type: "string",
      description: "Field guidance leaves.",
      examples: ["seed"],
      default: "seed",
      title: "Query",
      minLength: 1,
    },
    limits: {
      type: "object",
      description: "Nested guidance leaves.",
      properties: {
        max_results: {
          type: "integer",
          description: "Leaves.",
          minimum: 1,
          maximum: 500,
          default: 50,
        },
      },
      required: ["max_results"],
      additionalProperties: false,
    },
  },
  required: ["query"],
  dependentRequired: { limits: ["query"] },
  additionalProperties: false,
} as const;

const oversizedPairSchema = (): Record<string, unknown> => {
  const deepStructure = {
    type: "object",
    description: "Nested guidance that leaves.",
    properties: Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [
        `field_${index}`,
        { type: "string", minLength: 1, description: `Field ${index}` },
      ]),
    ),
    required: Array.from({ length: 40 }, (_, index) => `field_${index}`),
    additionalProperties: false,
  };
  return {
    type: "object",
    description: "Provide a complete capture pair.",
    properties: {
      before: structuredClone(deepStructure),
      after: structuredClone(deepStructure),
    },
    required: ["before", "after"],
    additionalProperties: false,
  };
};

describe("compact advertised input schema", () => {
  it("drops nested annotation prose while keeping validation keywords", () => {
    const { schema, presentation, guidance } = compactAtAdvertisedBudget(
      structuredClone(annotatedSchema),
    );
    expect(presentation).toBe("inline");
    expect(schema.description).toBeUndefined();
    expect(guidance).toEqual([
      "Root group guidance stays.",
      "When limits is provided, also provide query.",
      'Defaults: query="seed".',
    ]);
    expect(schema).toHaveProperty("properties.query", {
      type: "string",
      minLength: 1,
    });
    expect(schema).not.toHaveProperty("properties.limits.description");
    expect(schema).toHaveProperty("properties.limits.required", [
      "max_results",
    ]);
    expect(schema).not.toHaveProperty("dependentRequired");
    expect(schema.required).toEqual(["query"]);
  });

  it("keeps annotation-shaped keys inside literal const and enum data", () => {
    const literalMode = {
      description: "saved data",
      default: { keep: "me" },
    };
    const schema = inlineWithinBudget(
      {
        type: "object",
        properties: {
          mode: { enum: [literalMode] },
          pinned: { const: { description: "literal" } },
        },
      },
      16_384,
      { stripAnnotations: true },
    );
    expect(schema).toEqual({
      type: "object",
      properties: {
        mode: { enum: [literalMode] },
        pinned: { const: { description: "literal" } },
      },
    });
  });

  it("inlines local references without changing validation or literal data", () => {
    const original = {
      type: "object",
      $defs: { "observation/~": structuredClone(repeatedObservation) },
      properties: {
        before: { $ref: "#/$defs/observation~1~0" },
        after: { $ref: "#/$defs/observation~1~0" },
        literal: { type: "string", enum: ["$ref", "$defs"] },
      },
      required: ["before", "after"],
      additionalProperties: false,
    };
    const { schema, presentation } = compactAtAdvertisedBudget(original);
    expect(presentation).toBe("inline");
    expect(schema.$defs).toBeUndefined();
    const canonical = ajv.compile(original);
    const compact = ajv.compile(schema);
    const observation = {
      captured_url: "https://example.com",
      captured_at: "now",
      status_code: 200,
    };
    expect(
      advertisedInputDialectViolations({ name: "probe", inputSchema: schema }),
    ).toEqual([]);
    for (const input of [
      { before: observation, after: observation },
      { before: observation, after: { ...observation, status_code: 99 } },
      { before: observation, after: observation, literal: "$defs" },
    ])
      expect(compact(input)).toBe(canonical(input));
  });

  it("does not reintroduce unsupported dialect keywords in deep schemas", () => {
    let nested: Record<string, unknown> = { type: "string" };
    for (let level = 0; level < 12; level += 1)
      nested = { type: "object", properties: { child: nested } };
    const { schema, presentation, guidance } = compactAdvertisedInputSchema(
      {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: { deep: nested },
        dependentRequired: { detail: ["target"] },
      },
      1_500,
    );
    expect(presentation).toBe("inline");
    expect(schemaDepth(schema)).toBeLessThanOrEqual(10);
    expect(schema).not.toHaveProperty("$schema");
    expect(schema).not.toHaveProperty("dependentRequired");
    expect(guidance).toContain("When detail is provided, also provide target.");
  });

  it("keeps unconstrained JSON values accepting every value", () => {
    const canonical = {
      type: "object",
      properties: {
        normalized_result: {},
        json_value: jsonValueSchema(),
        literal: { const: {} },
      },
    };
    const { schema, presentation } = compactAtAdvertisedBudget(canonical);
    expect(presentation).toBe("reduced");
    expect(hasAdvertisedInputDialectViolation(schema)).toBe(false);
    expect(schema.properties).toEqual({});
    expect(reduceToShallowProperties(canonical, "").properties).toEqual({
      normalized_result: {},
      json_value: expect.anything(),
      literal: {},
    });
    const validate = ajv.compile(schema);
    for (const normalized_result of [
      null,
      true,
      {},
      [],
      42,
      "result",
      [[null, true, 42, "nested"], { values: [[], [false]] }],
    ])
      expect(
        validate({ normalized_result, json_value: normalized_result }),
      ).toBe(true);
  });

  it("preserves independent validation constraints on reference siblings", () => {
    const original = {
      type: "object",
      $defs: { text: { type: "string", minLength: 3 } },
      properties: {
        query: { $ref: "#/$defs/text", minLength: 1, maxLength: 5 },
      },
    };
    const { schema } = compactAtAdvertisedBudget(original);
    const validate = ajv.compile(schema);
    expect(validate({ query: "a" })).toBe(false);
    expect(validate({ query: "abc" })).toBe(true);
    expect(validate({ query: "abcdef" })).toBe(false);
  });
});

it("prunes deep branches without breaking closed objects, not, oneOf, or fitting enums", () => {
  const nest = (
    leaf: Record<string, unknown>,
    levels: number,
  ): Record<string, unknown> =>
    levels === 0
      ? leaf
      : {
          type: "object",
          properties: { child: nest(leaf, levels - 1) },
          required: ["child"],
          additionalProperties: false,
        };
  const closed = {
    type: "object",
    properties: { a: nest({ type: "string" }, 6) },
    required: ["a"],
    additionalProperties: false,
  };
  const prunedClosed = pruneSchemaBeyondDepth(closed);
  expect(prunedClosed).not.toBeUndefined();
  const validateClosed = ajv.compile(prunedClosed!);
  expect(
    validateClosed({ a: { child: { child: { child: { child: "x" } } } } }),
  ).toBe(true);
  expect(
    pruneSchemaBeyondDepth({
      type: "object",
      properties: { deep: { not: nest({ type: "string" }, 8) } },
    }),
  ).toBeUndefined();
  expect(
    pruneSchemaBeyondDepth({
      type: "object",
      properties: { deep: { oneOf: [nest({ type: "string" }, 8)] } },
    }),
  ).toBeUndefined();
  const withEnum = {
    type: "object",
    properties: {
      mode: nest({ type: "string", enum: ["a", "b"] }, 3),
      deep: nest({ type: "string" }, 9),
    },
  };
  const prunedEnum = pruneSchemaBeyondDepth(withEnum);
  expect(JSON.stringify(prunedEnum)).toContain('"enum":["a","b"]');
});

it("keeps pattern-admitted property names open in deep schemas", () => {
  let deep: Record<string, unknown> = { type: "string" };
  for (let level = 0; level < 12; level++)
    deep = { type: "object", properties: { next: deep } };
  const canonical = {
    type: "object",
    properties: { a: deep },
    patternProperties: { "^b$": { type: "string" } },
    additionalProperties: false,
  };
  const { schema, presentation } = compactAdvertisedInputSchema(
    canonical,
    10_000,
  );
  expect(presentation).toBe("inline");
  const compact = ajv.compile(schema);
  expect(ajv.compile(canonical)({ b: "ok" })).toBe(true);
  expect(compact({ b: "ok" })).toBe(true);
});

it("inlines the Kimi/Moonshot-rejected reference pattern from #9581", () => {
  const trigger = {
    type: "object",
    properties: { c: { $ref: "#/$defs/u" } },
    $defs: {
      u: {
        oneOf: [
          {
            type: "object",
            properties: { a: { $ref: "#/$defs/s" } },
            required: ["a"],
          },
          {
            type: "object",
            properties: { a: { $ref: "#/$defs/t" } },
            required: ["a"],
          },
        ],
      },
      s: { type: "string" },
      t: { type: "number" },
    },
  };
  const { schema, presentation } = compactAtAdvertisedBudget(trigger);
  expect(presentation).toBe("inline");
  expect(schema.$defs).toBeUndefined();
  expect(JSON.stringify(schema)).not.toContain('"$ref":');
  const canonical = ajv.compile(trigger);
  const compact = ajv.compile(schema);
  for (const [input, expected] of [
    [{ c: { a: "text" } }, true],
    [{ c: { a: 7 } }, true],
    [{ c: { a: false } }, false],
    [{ c: {} }, false],
    [{}, true],
    [{ c: null }, false],
  ] as const) {
    expect(canonical(input)).toBe(expected);
    expect(compact(input)).toBe(expected);
  }
});

it.each([
  {
    label: "non-null types",
    property: { type: ["string", "number"], minLength: 2, minimum: 5 },
    valid: ["ok", 5],
    invalid: ["x", 4, true],
  },
  {
    label: "JSON value types with typed array elements",
    property: {
      type: ["null", "boolean", "object", "array", "number", "string"],
      items: { type: "string", minLength: 2 },
    },
    valid: [null, true, {}, ["ok"], 5, "ok"],
    invalid: [[4], ["x"]],
  },
])(
  "keeps $label inline with their constraints",
  ({ property, valid, invalid }) => {
    const { schema, presentation } = compactAtAdvertisedBudget({
      type: "object",
      properties: { value: property },
    });
    expect(presentation).toBe("inline");
    expect(
      advertisedInputDialectViolations({ name: "probe", inputSchema: schema }),
    ).toEqual([]);
    const validate = ajv.compile(schema);
    for (const value of valid) expect(validate({ value })).toBe(true);
    for (const value of invalid) expect(validate({ value })).toBe(false);
  },
);

describe("portable dialect unions", () => {
  it("types homogeneous union items and widens oneOf to anyOf", () => {
    const original = {
      type: "object",
      properties: {
        actions: {
          type: "array",
          items: {
            oneOf: [
              {
                type: "object",
                properties: { kind: { const: "click" } },
                required: ["kind"],
              },
              {
                type: "object",
                properties: {
                  kind: { const: "type" },
                  text: { type: "string" },
                },
                required: ["kind", "text"],
              },
            ],
          },
        },
      },
    };
    const { schema, presentation } = compactAtAdvertisedBudget(original);
    expect(presentation).toBe("inline");
    expect(schema).toHaveProperty("properties.actions.items.type", "object");
    expect(schema).toHaveProperty("properties.actions.items.anyOf.length", 2);
    expect(
      advertisedInputDialectViolations({ name: "probe", inputSchema: schema }),
    ).toEqual([]);
    const canonical = ajv.compile(original);
    const advertised = ajv.compile(schema);
    for (const value of [
      [],
      [{ kind: "click" }],
      [{ kind: "type", text: "ok" }],
      [{ kind: "other" }],
      [{}],
      [{ text: "ok" }],
      [{ kind: "other", text: "ok" }],
      [{ kind: "type" }],
      [{ kind: "type", text: 1 }],
    ])
      expect(advertised({ actions: value })).toBe(
        canonical({ actions: value }),
      );
  });

  it("keeps mixed-type union items inline with typed branches", () => {
    const { schema, presentation } = compactAtAdvertisedBudget({
      type: "object",
      properties: {
        values: {
          type: "array",
          items: { anyOf: [{ type: "string" }, { type: "object" }] },
        },
      },
    });
    expect(presentation).toBe("inline");
    expect(schema).toHaveProperty("properties.values", {
      type: "array",
      items: { anyOf: [{ type: "string" }, { type: "object" }] },
    });
    const validate = ajv.compile(schema);
    expect(validate({ values: ["text", {}] })).toBe(true);
  });

  it("never trades a typed union for a type list the dialect rejects", () => {
    const canonical = {
      type: "object",
      properties: {
        value: { anyOf: [{ type: "string" }, { type: "number" }] },
      },
      required: ["value"],
      additionalProperties: false,
    };
    const { schema } = compactAtAdvertisedBudget(canonical);
    expect(schema.properties).toEqual({
      value: { anyOf: [{ type: "string" }, { type: "number" }] },
    });
    expect(
      advertisedInputDialectViolations({ name: "probe", inputSchema: schema })
        .map(({ detail }) => detail)
        .filter((detail) => detail === "type-list"),
    ).toEqual([]);
    const reduced = compactAdvertisedInputSchema(
      {
        ...canonical,
        description: "x".repeat(400),
        properties: {
          ...canonical.properties,
          label: { anyOf: [{ type: "string" }, { type: "null" }] },
          nested: {
            type: "object",
            properties: Object.fromEntries(
              Array.from({ length: 40 }, (_, index) => [
                `field_${String(index)}`,
                { type: "string", minLength: 1 },
              ]),
            ),
          },
        },
      },
      1024,
    );
    expect(reduced.presentation).toBe("reduced");
    expect(reduced.schema.properties).toMatchObject({
      value: { anyOf: [{ type: "string" }, { type: "number" }] },
      label: { anyOf: [{ type: "string" }, { type: "null" }] },
    });
    expect(
      advertisedInputDialectViolations({
        name: "probe",
        inputSchema: reduced.schema,
      }).filter(({ detail }) => detail === "type-list"),
    ).toEqual([]);
  });
});

describe("portable dialect literals and combinators", () => {
  it("types untyped string enums", () => {
    const { schema, presentation } = compactAtAdvertisedBudget({
      type: "object",
      properties: { mode: { enum: ["fast", "safe"] } },
      required: ["mode"],
    });
    expect(presentation).toBe("inline");
    expect(schema.properties).toEqual({
      mode: { type: "string", enum: ["fast", "safe"] },
    });
  });

  it("merges a single-branch union into its parent", () => {
    const { schema, presentation } = compactAtAdvertisedBudget({
      type: "object",
      properties: {
        query: {
          type: "object",
          properties: {
            seed: {
              oneOf: [
                { type: "object", properties: { kind: { type: "string" } } },
              ],
            },
          },
          required: ["seed"],
        },
      },
      required: ["query"],
    });
    expect(presentation).toBe("inline");
    expect(JSON.stringify(schema)).not.toContain("oneOf");
    expect(schema.properties).toEqual({
      query: {
        type: "object",
        properties: {
          seed: { type: "object", properties: { kind: { type: "string" } } },
        },
        required: ["seed"],
      },
    });
  });

  it("does not confuse keyword-named fields with schema keywords", () => {
    const { schema, presentation } = compactAtAdvertisedBudget({
      type: "object",
      properties: {
        enum: { type: "string" },
        oneOf: { type: "string" },
        default: { type: "boolean" },
      },
      required: ["enum", "oneOf"],
    });
    expect(presentation).toBe("inline");
    expect(schema.properties).toMatchObject({
      enum: { type: "string" },
      oneOf: { type: "string" },
      default: { type: "boolean" },
    });
  });
});

describe("compact input schema budget and reduction", () => {
  it("budgets repeated-reference expansion before materializing it", () => {
    const definitions: Record<string, unknown> = {
      leaf: structuredClone(repeatedObservation),
    };
    for (let index = 0; index < 30; index++) {
      const $ref = `#/$defs/${index === 0 ? "leaf" : `level${index - 1}`}`;
      definitions[`level${index}`] = {
        type: "object",
        properties: { left: { $ref }, right: { $ref } },
      };
    }
    const { schema, presentation } = compactAdvertisedInputSchema(
      {
        type: "object",
        $defs: definitions,
        properties: { tree: { $ref: "#/$defs/level29" } },
      },
      1024,
    );
    expect(presentation).toBe("reduced");
    expect(schemaBytes(schema)).toBeLessThanOrEqual(1024);
    expect(schema.properties).toEqual({ tree: { type: "object" } });
  });

  it("retains referenced object, array and nullable types in reduced inputs", () => {
    const original = {
      type: "object",
      $defs: {
        pair: oversizedPairSchema(),
        observations: {
          type: "array",
          items: structuredClone(repeatedObservation),
        },
        nullable: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
      properties: {
        capture: { $ref: "#/$defs/pair", description: "Complete capture." },
        observations: { $ref: "#/$defs/observations" },
        label: { $ref: "#/$defs/nullable" },
      },
    };
    const { schema, presentation } = compactAdvertisedInputSchema(
      original,
      1024,
    );
    expect(presentation).toBe("reduced");
    expect(schema.properties).toEqual({
      capture: { type: "object", description: "Complete capture." },
      observations: { type: "array", items: { type: "object" } },
      label: { anyOf: [{ type: "string" }, { type: "null" }] },
    });
    const validate = ajv.compile(schema);
    expect(validate({ capture: {}, observations: [], label: null })).toBe(true);
    const observation = {
      captured_url: "https://example.test/",
      captured_at: "2026-10-25T00:00:00Z",
      status_code: 200,
    };
    const canonicalObservations = ajv.compile(original.$defs.observations);
    expect(canonicalObservations([observation])).toBe(true);
    expect(canonicalObservations(["text"])).toBe(false);
    expect(
      validate({ capture: {}, observations: [observation], label: null }),
    ).toBe(true);
    expect(validate({ capture: {}, observations: ["text"], label: null })).toBe(
      false,
    );
    expect(validate({ capture: {}, observations: [], label: "capture" })).toBe(
      true,
    );
    expect(validate({ capture: "{}", observations: [], label: null })).toBe(
      false,
    );
  });

  it("reduces structurally oversized schemas to the shallow property presentation", () => {
    const compacted = compactAdvertisedInputSchema(oversizedPairSchema(), 1024);
    expect(compacted.presentation).toBe("reduced");
    expect(schemaBytes(compacted.schema)).toBeLessThanOrEqual(1024);
    expect(compacted.schema.type).toBe("object");
    expect(compacted.schema.description).toBeUndefined();
    expect(compacted.guidance.join(" ")).toContain(
      "Provide a complete capture pair.",
    );
    expect(compacted.guidance.join(" ")).toContain(
      "compact input schema profile",
    );
    const properties = compacted.schema.properties as Record<string, unknown>;
    expect(properties.before).toEqual({
      type: "object",
      description: "Nested guidance that leaves.",
    });
    expect(properties.after).toEqual(properties.before);
    expect(compacted.schema.required).toEqual(["before", "after"]);
  });

  it("keeps root names and types when scalar rules alone overflow the budget", () => {
    const operations = Array.from(
      { length: 1500 },
      (_, index) => `operation_${index}`,
    );
    const { schema, presentation } = compactAtAdvertisedBudget({
      type: "object",
      properties: {
        operation: { type: "string", enum: operations },
        count: { type: "integer", minimum: 1 },
      },
      required: ["operation"],
      additionalProperties: false,
    });
    expect(presentation).toBe("reduced");
    expect(schema.required).toEqual(["operation"]);
    expect(schema.properties).toEqual({
      operation: { type: "string" },
      count: { type: "integer" },
    });
  });
});

describe("compact input guidance and inline budget", () => {
  it("keeps the first smallest example that fits the UTF-8 byte budget", () => {
    const fits = { query: "a".repeat(1012) };
    const { guidance } = compactAdvertisedInputSchema(
      {
        type: "object",
        properties: {
          query: { type: "string" },
          nested: oversizedPairSchema(),
        },
        examples: [
          undefined,
          { query: "é".repeat(507) },
          fits,
          { query: "é".repeat(506) },
        ],
      },
      1024,
    );
    expect(guidance).toContain(`Example arguments: ${JSON.stringify(fits)}`);
  });

  it("states defaults through each property's own reference scope", () => {
    const { guidance } = compactAdvertisedInputSchema(
      {
        type: "object",
        $defs: { mode: { type: "string", default: "root" } },
        properties: {
          mode: {
            $id: "https://example.test/mode.json",
            $ref: "#/$defs/mode",
            $defs: {
              mode: { $ref: "#/$defs/chained" },
              chained: { type: "string", default: "local" },
            },
          },
          nested: oversizedPairSchema(),
        },
      },
      1024,
    );
    expect(guidance).toContain('Defaults: mode="local".');
  });

  it("keeps inline presentations deterministic and within the provider budget", () => {
    const input = {
      type: "object",
      description: "Group guidance.",
      properties: {
        before: structuredClone(repeatedObservation),
        after: structuredClone(repeatedObservation),
        normalization: {
          type: "object",
          description: "Rules.",
          properties: { rules: { type: "array", items: { type: "string" } } },
        },
      },
    };
    const copy = structuredClone(input);
    const result = compactAtAdvertisedBudget(input);
    expect(result).toEqual(compactAtAdvertisedBudget(copy));
    expect(result.presentation).toBe("inline");
    expect(schemaBytes(result.schema)).toBeLessThanOrEqual(
      ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
    );
  });
});

it.each([
  ["draft-2020-12", "https://example.test/nested"],
  ["draft-2020-12", "nested.json"],
  ["draft-07", "https://example.test/nested"],
  ["draft-07", "nested.json"],
] as const)(
  "keeps embedded resource references scoped when inlining twice in %s with %s",
  (dialect, id) => {
    const source = {
      $schema: schemaUri(dialect),
      $id: "https://example.test/root.json",
      type: "object",
      definitions: {
        target: { type: "string" },
        nested: {
          $id: id,
          type: "object",
          definitions: { target: { type: "number" } },
          properties: { value: { $ref: "#/definitions/target" } },
          required: ["value"],
        },
      },
      properties: {
        before: { $ref: "#/definitions/nested" },
        after: { $ref: "#/definitions/nested" },
      },
      required: ["before", "after"],
    };
    checkExpansion(
      dialect,
      source,
      [7, "seven", null].map((value) => ({
        before: { value },
        after: { value },
      })),
    );
  },
);

it.each(drafts)(
  "keeps the embedded resource scope for a fragment target that contains a local reference in %s",
  (dialect) => {
    const source = {
      $schema: schemaUri(dialect),
      $id: "https://example.test/root.json",
      type: "object",
      definitions: {
        leaf: { type: "string" },
        nested: {
          $id: "nested.json",
          definitions: {
            leaf: { type: "number" },
            proxy: { $ref: "#/definitions/leaf" },
          },
        },
      },
      properties: {
        child: { $ref: "nested.json#/definitions/proxy" },
      },
      required: ["child"],
    };
    checkExpansion(
      dialect,
      source,
      [7, "seven", null].map((value) => ({ child: value })),
    );
  },
);

it("decodes URI fragments and JSON Pointer escapes through schema arrays", () => {
  const source = {
    type: "object",
    definitions: { "a/b~": { prefixItems: [{ type: "number" }] } },
    properties: { value: { $ref: "#/definitions/a%7E1b%7E0/prefixItems/0" } },
  };
  const result = compactAtAdvertisedBudget(source);
  expect(result.presentation).toBe("inline");
  const canonical = ajv.compile(source);
  const advertised = ajv.compile(result.schema);
  for (const value of [7, "seven", null])
    expect(advertised({ value })).toBe(canonical({ value }));
});

it.each(["$dynamicRef", "$recursiveRef"])(
  "does not strip resource identities from a partially expanded %s closure",
  (keyword) => {
    const result = compactAtAdvertisedBudget({
      type: "object",
      definitions: {
        nested: {
          $id: "https://example.test/nested",
          type: "object",
          properties: { next: { [keyword]: "#" } },
        },
      },
      properties: { child: { $ref: "#/definitions/nested" } },
    });
    expect(result.presentation).toBe("reduced");
    expect(JSON.stringify(result.schema)).not.toContain('"$ref":');
    expect(result.guidance.join(" ")).toContain("canonical");
  },
);

it.each(["#root", "#root.v1", ""])(
  "retains the document URI of a Draft 7 root with suffix %j",
  (suffix) => {
    const document = "https://example.test/schema/root.json";
    const source = {
      $schema: schemaUri("draft-07"),
      $id: document + suffix,
      type: "object",
      definitions: { text: { type: "string" } },
      properties: {
        a: { $ref: document + "#/definitions/text" },
        b: { $ref: "root.json#/definitions/text" },
      },
    };
    checkExpansion("draft-07", source, [
      {},
      { a: "text", b: "label" },
      { a: 1 },
      { b: false },
    ]);
    const { schema } = compactAtAdvertisedBudget(source);
    expect(hasAdvertisedInputDialectViolation(schema)).toBe(false);
    expect(schema.properties).toMatchObject({
      a: { type: "string" },
      b: { type: "string" },
    });
  },
);

it.each(["", "#legacy", "https://example.test/root.json"])(
  "does not invent a pointer resource for an aliased or ambiguous nested ID %j",
  (id) => {
    const canonical = {
      $id: "https://example.test/root.json",
      type: "object",
      definitions: {
        target: { type: "string" },
        nested: {
          $id: id,
          type: "object",
          definitions: { target: { type: "number" } },
          properties: { value: { $ref: "#/definitions/target" } },
        },
      },
      properties: { child: { $ref: "#/definitions/nested" } },
    };
    const result = compactAtAdvertisedBudget(canonical);
    expect(result.presentation).toBe("reduced");
    expect(hasAdvertisedInputDialectViolation(result.schema)).toBe(false);
    expect(result.schema.properties).toEqual({});

    expect(reduceToShallowProperties(canonical, "").properties).toEqual({
      child: {},
    });
  },
);

it("uses explicit reduction for Draft 7 reference siblings with conflicting client semantics", () => {
  const result = compactAtAdvertisedBudget({
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    definitions: { value: { type: "number" } },
    properties: { value: { $ref: "#/definitions/value", maximum: 5 } },
  });
  expect(result.presentation).toBe("reduced");
  expect(result.schema.properties).toEqual({ value: { type: "number" } });
});

it.each(drafts)(
  "removes embedded dialect declarations only after static expansion in %s",
  (dialect) => {
    const $schema = schemaUri(dialect);
    const shared = { $ref: "#/definitions/value" };
    const source = {
      $schema,
      $id: "https://example.test/root",
      type: "object",
      properties: Object.fromEntries(
        ["string", "number"].map((type) => [
          type,
          {
            $schema,
            $id: `${type}.json#`,
            type: "object",
            definitions: { value: { type } },
            properties: { value: shared },
            required: ["value"],
          },
        ]),
      ),
      required: ["string", "number"],
    };
    checkExpansion(dialect, source, [
      { string: { value: "a" }, number: { value: 7 } },
      { string: { value: 7 }, number: { value: "a" } },
    ]);
  },
);

it.each(["child.json", "https://example.test/child.json"])(
  "does not expand ambiguous sibling resources with ID %s",
  ($id) => {
    const canonical = {
      type: "object",
      properties: Object.fromEntries(
        ["string", "number"].map((type) => [
          type,
          {
            $id,
            type: "object",
            definitions: { value: { type } },
            properties: { value: { $ref: "#/definitions/value" } },
          },
        ]),
      ),
    };
    const result = compactAtAdvertisedBudget(canonical);
    expect(result.presentation).toBe("reduced");
    expect(hasAdvertisedInputDialectViolation(result.schema)).toBe(false);
    expect(result.schema.properties).toEqual({});

    expect(reduceToShallowProperties(canonical, "").properties).toEqual({
      string: {},
      number: {},
    });
  },
);

it("includes restored root identity in the compact byte budget", () => {
  const canonical = {
    $id: `https://example.test/${"a".repeat(1024)}`,
    type: "object",
    properties: { value: { type: "number" } },
  };
  expect(inlineWithinBudget(canonical, 512)).toBeUndefined();
  const result = compactAdvertisedInputSchema(canonical, 512);
  expect(schemaBytes(result.schema)).toBeLessThanOrEqual(512);
  expect(result.schema.properties).toEqual({ value: { type: "number" } });
});

it("bounds an oversized root description while retaining an object input", () => {
  const budget = ADVERTISED_INPUT_SCHEMA_MAX_BYTES;
  const result = compactAdvertisedInputSchema(
    { type: "object", description: "x".repeat(budget + 1), properties: {} },
    budget,
  );
  expect(schemaBytes(result.schema)).toBeLessThanOrEqual(budget);
  const validate = ajv.compile(result.schema);
  expect(validate({ value: "allowed" })).toBe(true);
  expect(validate("not an object")).toBe(false);
});

const reducedPresentation = (
  properties: Record<string, unknown>,
  $defs: Record<string, unknown> = {},
) => {
  const canonical = {
    type: "object",
    $defs,
    properties: { mode: {}, ...properties },
  };
  const result = compactAtAdvertisedBudget(canonical);
  expect(result.presentation).toBe("reduced");
  expect(hasAdvertisedInputDialectViolation(result.schema)).toBe(false);
  const shallow = reduceToShallowProperties(canonical, "");
  return {
    advertised: result.schema.properties,
    shallow: shallow.properties,
    validateCanonical: ajv.compile(canonical),
    validateAdvertised: ajv.compile(result.schema),
  };
};

const reducedArrayCases = [
  [
    "string elements",
    { type: "array", items: { type: "string", minLength: 1 } },
    { type: "array", items: { type: "string" } },
    [["a", "b"]],
  ],
  [
    "object union elements",
    {
      type: "array",
      minItems: 1,
      items: {
        oneOf: [
          {
            type: "object",
            properties: { kind: { const: "click" } },
            required: ["kind"],
          },
          {
            type: "object",
            properties: { kind: { const: "type" } },
            required: ["kind"],
          },
        ],
      },
    },
    { type: "array", items: { type: "object" } },
    [[{ kind: "click" }, { kind: "type" }]],
  ],
  [
    "referenced elements",
    { type: "array", items: { $ref: "#/$defs/ordinal" } },
    { type: "array", items: { type: "integer" } },
    [[0, 7]],
  ],
  [
    "nested array elements",
    {
      type: "array",
      items: { type: "array", items: { type: "number" } },
    },
    { type: "array", items: { type: "array", items: { type: "number" } } },
    [[[1.5], []]],
  ],
  [
    "mixed scalar and object elements",
    {
      type: "array",
      items: { anyOf: [{ type: "string" }, { type: "object" }] },
    },
    {
      type: "array",
      items: { anyOf: [{ type: "string" }, { type: "object" }] },
    },
    [["text", {}]],
  ],
  [
    "elements that may be arrays or scalars",
    {
      type: "array",
      items: {
        anyOf: [
          { type: "string" },
          { type: "array", items: { type: "string" } },
        ],
      },
    },
    { omitted: { type: "array", items: {} } },
    [["text", ["nested"]]],
  ],
  [
    "tuple elements",
    {
      type: "array",
      prefixItems: [{ type: "integer" }],
      items: { type: "string" },
    },
    { omitted: { type: "array", items: {} } },
    [[1, "rest"]],
  ],
  [
    "nullable arrays",
    {
      anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }],
    },
    {
      anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }],
    },
    [null, ["text"]],
  ],
] as const;

describe("reduced array item presentation", () => {
  it.each(reducedArrayCases)(
    "advertises %s without placing items beside a non-array type",
    (_label, property, expected, canonicalValues) => {
      const { advertised, shallow, validateCanonical, validateAdvertised } =
        reducedPresentation(
          { values: property },
          { ordinal: { type: "integer", minimum: 0 } },
        );
      const omitted = "omitted" in expected;
      expect(shallow).toEqual({
        mode: {},
        values: omitted ? expected.omitted : expected,
      });
      expect(advertised).toEqual(omitted ? {} : { values: expected });
      for (const values of canonicalValues) {
        expect(validateCanonical({ values })).toBe(true);
        expect(validateAdvertised({ values })).toBe(true);
      }
    },
  );

  it("stops deriving element types at the nested array depth bound", () => {
    let property: Record<string, unknown> = { type: "string" };
    for (let level = 0; level < 5; level += 1)
      property = { type: "array", items: property };
    const { advertised, shallow, validateAdvertised } = reducedPresentation({
      values: property,
    });
    expect(advertised).toEqual({});
    expect(shallow).toEqual({
      mode: {},
      values: {
        type: "array",
        items: {
          type: "array",
          items: { type: "array", items: { type: "array", items: {} } },
        },
      },
    });
    expect(validateAdvertised({ values: [[[[["deep"]]]]] })).toBe(true);
  });

  it("drops conditional branches, which only widens", () => {
    const canonical = {
      type: "object",
      properties: { view: { type: "string" } },
      if: { properties: { view: { const: "x" } }, required: ["view"] },
      then: { required: ["view"] },
      else: { properties: { view: { not: {} } } },
    };
    const { schema, presentation } = compactAtAdvertisedBudget(canonical);
    expect(presentation).toBe("inline");
    expect(schema).toEqual({
      type: "object",
      properties: { view: { type: "string" } },
    });
    const canonicalValidate = ajv.compile(canonical);
    const advertisedValidate = ajv.compile(schema);
    for (const input of [{}, { view: "x" }, { view: "y" }]) {
      expect(canonicalValidate(input)).toBe(input.view !== "y");
      expect(advertisedValidate(input)).toBe(true);
    }
  });
});

describe("budgeted annotation stripping", () => {
  it("preserves validation and refuses references to removed annotations", () => {
    const cases: readonly [Record<string, unknown>, unknown][] = [
      [
        {
          type: "object",
          description: "Root doc stays.",
          default: { x: 1 },
          properties: {
            default: { type: "boolean", default: true, title: "Default flag" },
            any: { description: "Becomes json value schema." },
            forbid: { not: { description: "Empty negation." } },
            aliased: {
              $ref: "#/$defs/leaf",
              description: "Sibling doc drops.",
            },
          },
          $defs: {
            leaf: { type: "string", description: "Def doc drops.", title: "L" },
          },
        },
        {
          type: "object",
          description: "Root doc stays.",
          properties: {
            default: { type: "boolean" },
            any: jsonValueSchema(),
            forbid: { not: {} },
            aliased: { type: "string" },
          },
        },
      ],
      [
        {
          $schema: "http://json-schema.org/draft-07/schema#",
          type: "object",
          definitions: { leaf: { type: "number", examples: [1] } },
          properties: {
            count: { $ref: "#/definitions/leaf", description: "Doc drops." },
          },
        },
        {
          $schema: "http://json-schema.org/draft-07/schema#",
          type: "object",
          properties: { count: { type: "number" } },
        },
      ],
      [
        {
          type: "object",
          $defs: {
            node: { type: "string", default: "fallback" },
          },
          properties: {
            bad: { $ref: "#/$defs/node/default" },
          },
        },
        undefined,
      ],
      [
        {
          type: "object",
          properties: {
            bad: { $ref: "#/properties/x/description" },
            x: { type: "string", description: "Stripped doc" },
          },
        },
        undefined,
      ],
    ];
    for (const [schema, expected] of cases) {
      const actual = inlineWithinBudget(schema, 16_384, {
        stripAnnotations: true,
        references: new JsonSchemaReferences(schema),
      });
      expect(actual).toEqual(expected);
    }
  });
});

describe("hasAdvertisedInputDialectViolation", () => {
  it("agrees with advertisedInputDialectViolations across synthetic and failing cases", () => {
    const cases: Record<string, unknown>[] = [
      { type: "object", properties: { name: { type: "string" } } },
      { type: "string" },
      { type: "object", oneOf: [{ type: "object" }] },
      {
        type: "object",
        properties: { bad: { type: "string", pattern: "[a-" } },
      },
      { type: "object", properties: { bad: { type: "array" } } },
      {
        type: "object",
        properties: { bad: { type: "string", enum: [] } },
      },
      {
        type: "object",
        properties: { "1bad": { type: "string" } },
      },
      {
        type: "object",
        properties: {
          ok: {
            anyOf: [{ type: "string" }, { type: "null" }],
          },
        },
      },
    ];
    for (const schema of cases) {
      const expected =
        advertisedInputDialectViolations({
          name: "tool_name",
          inputSchema: schema,
        }).length > 0;
      expect(hasAdvertisedInputDialectViolation(schema)).toBe(expected);
    }
  });
});

it("falls back to a bounded input contract for a large literal union", () => {
  const values = Array.from({ length: 150_000 }, (_, i) => String(i));
  const { schema } = compactAtAdvertisedBudget({
    type: "object",
    properties: {
      code: {
        anyOf: [
          { type: "string", enum: values },
          { type: "string", const: "unknown" },
        ],
      },
    },
    required: ["code"],
    additionalProperties: false,
  });
  expect(schemaBytes(schema)).toBeLessThanOrEqual(
    ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
  );
  expect(schema).toMatchObject({
    properties: { code: { type: "string" } },
    required: ["code"],
  });
});

it("retains nested array item types when wide alternatives exceed the budget", () => {
  const nested = { type: "array", items: { type: "integer" } };
  const { schema } = compactAtAdvertisedBudget({
    type: "object",
    properties: {
      code: {
        type: "array",
        items: { anyOf: Array.from({ length: 150_000 }, () => nested) },
      },
    },
    required: ["code"],
    additionalProperties: false,
  });
  expect(schemaBytes(schema)).toBeLessThanOrEqual(
    ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
  );
  expect(schema).toMatchObject({
    properties: { code: { type: "array", items: nested } },
    required: ["code"],
  });
});

it.each(["$defs", "definitions"])(
  "inlines sibling references when %s declares a definition named $id",
  (keyword) => {
    const mode = { type: "string", enum: ["fast", "full"] };
    const result = compactAtAdvertisedBudget({
      type: "object",
      [keyword]: { $id: { type: "string" }, mode },
      properties: { selected: { $ref: `#/${keyword}/mode` } },
    });
    expect(result.presentation).toBe("inline");
    expect(result.schema.properties).toEqual({ selected: mode });
  },
);

it("distinguishes a property named $id from a resource named properties", () => {
  const references = new JsonSchemaReferences({
    properties: {
      $id: { type: "string" },
      properties: {
        $id: "nested.json",
        properties: { mode: { type: "string" } },
      },
    },
  });
  expect(
    references.resolve(references.rootScope, "#/properties/$id"),
  ).toMatchObject({
    kind: "target",
    value: { type: "string" },
  });
  expect(
    references.resolve(
      references.rootScope,
      "#/properties/properties/properties/mode",
    ),
  ).toEqual({
    kind: "unresolved",
    reason: "resource-boundary",
  });
});

it.each([
  ["draft-2020-12", "$defs"],
  ["draft-07", "definitions"],
] as const)(
  "inlines a reference to an embedded resource by its identifier in %s",
  (dialect, keyword) => {
    const source = {
      $schema: schemaUri(dialect),
      $id: "https://example.test/root.json",
      type: "object",
      [keyword]: {
        nested: {
          $id: "nested.json",
          type: "object",
          properties: { value: { type: "number" } },
          required: ["value"],
          additionalProperties: false,
        },
      },
      properties: { child: { $ref: "nested.json" } },
      required: ["child"],
      additionalProperties: false,
    };
    checkExpansion(dialect, source, [
      { child: { value: 7 } },
      { child: { value: "x" } },
    ]);
  },
);

it("preserves embedded resource scope when reducing properties that reference nested definitions", () => {
  const padding = Object.fromEntries(
    Array.from({ length: 500 }, (_, index) => [
      `field_${index}`,
      { type: "string", minLength: 1 },
    ]),
  );
  const source = {
    $id: "https://example.test/root.json",
    type: "object",
    $defs: {
      sub: {
        $id: "sub.json",
        $defs: {
          tag: { type: "string", enum: ["alpha", "beta"], default: "alpha" },
          tagAlias: { $ref: "#/$defs/tag" },
          item: { type: "integer" },
          list: { type: "array", items: { $ref: "#/$defs/item" } },
          choiceA: { type: "string", const: "fast" },
          choiceB: { type: "string", const: "full" },
          modeUnion: {
            anyOf: [{ $ref: "#/$defs/choiceA" }, { $ref: "#/$defs/choiceB" }],
          },
        },
      },
    },
    properties: {
      tag: { $ref: "sub.json#/$defs/tagAlias" },
      tags: { $ref: "sub.json#/$defs/list" },
      mode: { $ref: "sub.json#/$defs/modeUnion" },
      extra: { type: "object", properties: padding },
    },
    required: ["tag", "tags", "mode"],
  };
  const compacted = compactAtAdvertisedBudget(source);
  expect(compacted.presentation).toBe("reduced");
  expect(compacted.schema).toHaveProperty(["properties", "tag"], {
    type: "string",
    enum: ["alpha", "beta"],
  });
  expect(compacted.schema).toHaveProperty(["properties", "tags"], {
    type: "array",
    items: { type: "integer" },
  });
  expect(compacted.schema).toHaveProperty(["properties", "mode"], {
    type: "string",
    enum: ["fast", "full"],
  });
  expect(compacted.guidance.join(" ")).toContain('tag="alpha"');
});

it("records chained references reached through embedded resource data in the target scope", () => {
  const references = new JsonSchemaReferences({
    $id: "https://example.test/root.json",
    type: "object",
    properties: {
      alias: { $ref: "sub.json#/default/first" },
    },
    $defs: {
      sub: {
        $id: "sub.json",
        $defs: { leaf: { type: "string" } },
        default: {
          first: { $ref: "#/$defs/leaf" },
        },
      },
    },
  });
  const resolved = [...references.references()].map(({ scope, target }) => ({
    baseUri: scope.baseUri,
    target,
  }));
  expect(resolved).toContainEqual({
    baseUri: "https://example.test/sub.json",
    target: expect.objectContaining({
      kind: "target",
      value: { type: "string" },
    }),
  });
});

it.each(drafts)(
  "keeps portable siblings when reduced %s fields cannot describe their items",
  (dialect) => {
    const validator = validatorFor(dialect);
    const names = Array.from({ length: 5 }, (_, i) => "array" + String(i));
    for (const closed of [false, true]) {
      for (const items of [
        {},
        { type: "array", items: {} },
        { type: "null" },
      ]) {
        const original = {
          $schema: schemaUri(dialect),
          type: "object",
          properties: {
            key: { type: "string" },
            ids: { type: "array", items: { type: "integer" } },
            ...Object.fromEntries(
              names.map((name) => [
                name,
                { type: "array", items, description: "a".repeat(2_000) },
              ]),
            ),
          },
          required: ["key", "array0"],
          additionalProperties: !closed,
        };
        const { schema, presentation } = compactAtAdvertisedBudget(original);
        expect(presentation).toBe("reduced");
        expect(hasAdvertisedInputDialectViolation(schema)).toBe(false);
        expect(schema.properties).toEqual({
          key: { type: "string" },
          ids: { type: "array", items: { type: "integer" } },
        });
        expect(schema.required).toEqual(["key"]);
        const canonical = validator.compile(original);
        const compact = validator.compile(schema);
        for (const array0 of [[], [null], [[]], [[1]], ["mixed", {}]]) {
          const input = { key: "text", ids: [1, 2], array0 };
          if (canonical(input)) expect(compact(input)).toBe(true);
        }
        expect(compact({ key: "text", ids: [false], array0: [] })).toBe(false);
        expect(compact({ ids: [1], array0: [] })).toBe(false);
      }
    }
  },
);
