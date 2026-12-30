import { describe, expect, it } from "vitest";

import {
  schemaBytes,
  validatorFor,
} from "./advertisedSchemaValidator.fixture.js";
import { schemaDepth } from "./compactJsonSchema.js";
import {
  compactAdvertisedOutputSchema,
  presentAdvertisedOutputSchema,
} from "./compactOutputSchema.js";
import { COMPACT_OUTPUT_SCHEMA_BUDGET_BYTES } from "./mcpSchemaPresentation.js";
import { advertisedOutputJsonSchema } from "./toolSchemaMetadata.js";
import { toolContract } from "./toolContracts.js";

const ajv = validatorFor();
const deepProperty = (typed: boolean) => {
  let nested: Record<string, unknown> = { type: "string" };
  for (let i = 0; i < 9; i++)
    nested = {
      ...(typed ? { type: "object" } : {}),
      properties: { child: nested },
    };
  return nested;
};

const annotatedSchema = {
  type: "object",
  description: "Root result guidance stays.",
  properties: {
    value: {
      type: "string",
      description: "Field guidance leaves.",
      examples: ["seed"],
      default: "seed",
      title: "Value",
    },
    nested: {
      type: "object",
      description: "Nested guidance leaves.",
      properties: {
        count: { type: "integer", description: "Leaves.", minimum: 1 },
      },
      required: ["count"],
      additionalProperties: false,
    },
  },
  required: ["value", "nested"],
  additionalProperties: false,
} as const;

const referencedSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "urn:rea:tool-output:sha256:fixture",
  type: "object",
  properties: {
    entries: { type: "array", items: { $ref: "#/$defs/entry" } },
  },
  required: ["entries"],
  $defs: {
    entry: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
} as const;

describe("compact advertised output schema", () => {
  it("keeps nullable integers valid when a deep sibling triggers pruning", () => {
    const { schema, presentation } = compactAdvertisedOutputSchema(
      {
        type: "object",
        properties: {
          count: { type: ["integer", "null"] },
          deep: deepProperty(true),
        },
        required: ["count", "deep"],
      },
      100_000,
    );
    expect(presentation).toBe("inline");
    const validate = ajv.compile(schema);
    expect(validate({ count: 5, deep: {} })).toBe(true);
    expect(validate({ count: null, deep: {} })).toBe(true);
    expect(validate({ count: 1.5, deep: {} })).toBe(false);
    expect(schemaBytes(schema)).toBeLessThanOrEqual(100_000);
  });

  it("keeps untyped deep schemas accepting every value after pruning", () => {
    const { schema, presentation } = compactAdvertisedOutputSchema(
      {
        type: "object",
        properties: { deep: deepProperty(false) },
        required: ["deep"],
      },
      100_000,
    );
    expect(schema.required).toEqual(["deep"]);
    expect(schema.type).toBe("object");
    expect(schema).toHaveProperty(
      "properties.deep.properties.child.properties.child.properties.child",
      {},
    );
    expect(schemaDepth(schema)).toBe(8);
    expect(presentation).toBe("inline");
    const validate = ajv.compile(schema);
    for (const value of [null, 1, "text", false, [], { nested: true }]) {
      let deep: unknown = value;
      for (let depth = 0; depth <= 3; depth++) {
        expect(validate({ deep }), JSON.stringify({ deep })).toBe(true);
        deep = { child: deep };
      }
    }
  });

  it("drops nested annotation prose while keeping the root guidance and validation", () => {
    const { schema, presentation } = compactAdvertisedOutputSchema(
      structuredClone(annotatedSchema),
      4 * 1024,
    );
    expect(presentation).toBe("inline");
    expect(schema.description).toBe("Root result guidance stays.");
    expect(schema).toHaveProperty("properties.value", { type: "string" });
    expect(schema).not.toHaveProperty("properties.nested.description");
    expect(schema).toHaveProperty("properties.nested.required", ["count"]);
    expect(schema.required).toEqual(["value", "nested"]);
    expect(schema.additionalProperties).toBe(false);
  });

  it("inlines local definitions and drops the content-bound identity", () => {
    const { schema, presentation } = compactAdvertisedOutputSchema(
      structuredClone(referencedSchema),
      4 * 1024,
    );
    expect(presentation).toBe("inline");
    expect(schema.$defs).toBeUndefined();
    expect(schema.$id).toBeUndefined();
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    const validate = ajv.compile(schema);
    expect(validate({ entries: [{ name: "entry" }] })).toBe(true);
    expect(validate({ entries: [{}] })).toBe(false);
    expect(validate({ entries: ["entry"] })).toBe(false);
  });

  it("keeps a non-object root accepting every JSON value when it cannot fit", () => {
    const arraySchema = {
      type: "array",
      items: Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [
          `field_${index}`,
          { type: "string", description: `Field ${index}` },
        ]),
      ),
    };
    const { schema, presentation } = compactAdvertisedOutputSchema(
      arraySchema,
      128,
    );
    expect(presentation).toBe("reduced");
    expect(schemaBytes(schema)).toBeLessThanOrEqual(128);
    const validate = ajv.compile(schema);
    expect(validate(["anything"])).toBe(true);
    expect(validate({ also: "anything" })).toBe(true);
  });
});

describe("compact object-union output schemas", () => {
  it("uses the listed root type when reducing a wide output union", () => {
    const branch = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 40 }, (_, index) => [
          `field_${index}`,
          { type: "string", description: `field ${index} `.repeat(30) },
        ]),
      ),
      additionalProperties: false,
    };
    const wide = { oneOf: [branch, branch] };
    const compacted = presentAdvertisedOutputSchema(
      { type: "object", ...wide },
      { budgetBytes: 256 },
    );
    const unstamped = presentAdvertisedOutputSchema(wide, { budgetBytes: 256 });
    expect(compacted.type).toBe("object");
    expect(unstamped).toEqual({
      type: ["null", "boolean", "object", "array", "number", "string"],
      items: {},
    });
  });

  it("keeps an object-stamped union's alternatives when the canonical schema cannot inline", () => {
    const canonical = advertisedOutputJsonSchema(
      toolContract("search_guidance"),
    );
    expect(canonical.type).toBeUndefined();
    expect(Array.isArray(canonical.oneOf)).toBe(true);
    const { schema, presentation } = compactAdvertisedOutputSchema(
      { type: "object", ...canonical },
      COMPACT_OUTPUT_SCHEMA_BUDGET_BYTES,
    );
    expect(presentation).toBe("reduced");
    expect(schema.properties).toBeUndefined();
    expect(schema.type).toBe("object");
    const alternatives = schema.anyOf as Record<string, unknown>[];
    expect(alternatives.length).toBeGreaterThan(1);
    expect(
      alternatives.every(
        (branch) =>
          branch.type === "object" &&
          typeof (branch.properties as Record<string, unknown> | undefined)
            ?.status === "object",
      ),
    ).toBe(true);
    const validate = ajv.compile(schema);
    for (const [status, message] of [
      ["bundle_unavailable", "The guidance bundle is not installed."],
      ["stale_continuation", "The continuation no longer matches this bundle."],
    ])
      expect(
        validate({
          status,
          source: "installed_rea_guidance",
          content_kind: "documentation",
          message,
        }),
        status,
      ).toBe(true);
    expect(validate([])).toBe(false);
    expect(schemaBytes(schema)).toBeLessThanOrEqual(
      COMPACT_OUTPUT_SCHEMA_BUDGET_BYTES,
    );
  });

  it("keeps an already object-typed workflow union's alternatives", () => {
    const { schema, presentation } = compactAdvertisedOutputSchema(
      advertisedOutputJsonSchema(toolContract("guided_workflows")),
      COMPACT_OUTPUT_SCHEMA_BUDGET_BYTES,
    );
    expect(presentation).toBe("reduced");
    expect(schema.type).toBe("object");
    expect(schema.properties).toBeUndefined();
    const alternatives = schema.anyOf as Record<string, unknown>[];
    expect(alternatives).toHaveLength(2);
    const validate = ajv.compile(schema);
    expect(
      validate({
        action: "list",
        workflows: [
          {
            workflow_id: "inspect",
            description: "Inspect one artifact.",
            arguments: [],
          },
        ],
      }),
    ).toBe(true);
    expect(
      validate({
        action: "render",
        workflow_id: "inspect",
        rendered_prompt: "Inspect the artifact.",
      }),
    ).toBe(true);
    expect(validate([])).toBe(false);
    expect(schemaBytes(schema)).toBeLessThanOrEqual(
      COMPACT_OUTPUT_SCHEMA_BUDGET_BYTES,
    );
  });

  it("keeps a fitting object-stamped union inline, including the object type", () => {
    const canonical = advertisedOutputJsonSchema(
      toolContract("read_guidance_section"),
    );
    const { schema, presentation } = compactAdvertisedOutputSchema(
      { type: "object", ...canonical },
      COMPACT_OUTPUT_SCHEMA_BUDGET_BYTES,
    );
    expect(presentation).toBe("inline");
    expect(schema.type).toBe("object");
    expect(Array.isArray(schema.oneOf)).toBe(true);
    expect(schema.$id).toBeUndefined();
  });
});

it("preserves embedded resource scope when reducing a referenced object-union member", () => {
  const padding = Object.fromEntries(
    Array.from({ length: 40 }, (_, index) => [
      `pad_${index}`,
      { type: "string", description: "padding ".repeat(20) },
    ]),
  );
  const canonical = {
    $id: "https://example.test/root.json",
    type: "object",
    $defs: {
      sub: {
        $id: "sub.json",
        $defs: {
          status: { type: "string", enum: ["ok", "error"] },
          branch: {
            type: "object",
            properties: {
              status: { $ref: "#/$defs/status" },
              details: { type: "object", properties: padding },
            },
            required: ["status"],
          },
        },
      },
    },
    oneOf: [
      { $ref: "sub.json#/$defs/branch" },
      {
        type: "object",
        properties: {
          status: { type: "string", const: "empty" },
          details: { type: "object", properties: padding },
        },
        required: ["status"],
      },
    ],
  };
  const { schema, presentation } = compactAdvertisedOutputSchema(
    canonical,
    2048,
  );
  expect(presentation).toBe("reduced");
  expect(schema).toHaveProperty(["anyOf", 0, "properties", "status"], {
    type: "string",
    enum: ["ok", "error"],
  });
  const validate = ajv.compile(schema);
  expect(validate({ status: "ok" })).toBe(true);
  expect(validate({ status: "unexpected" })).toBe(false);
});

it.each(["target-first", "owner-first"] as const)(
  "keeps the type of a reference discovered through an embedded default (%s)",
  (order) => {
    const target = { $ref: "dir/inner.json#/$defs/Alias" };
    const owner = { $ref: "dir/child.json#/default/inner" };
    const canonical = {
      $id: "https://example.test/root.json",
      type: "object",
      $defs: {
        Wanted: { type: "string" },
        child: {
          $id: "dir/child.json",
          default: {
            inner: {
              $id: "inner.json",
              $defs: {
                Alias: { $ref: "#/$defs/Wanted" },
                Wanted: { type: "number" },
              },
            },
          },
        },
      },
      properties:
        order === "target-first"
          ? { x: target, helper: owner }
          : { helper: owner, x: target },
    };
    const { schema } = compactAdvertisedOutputSchema(canonical, 4096);
    expect(schema).toHaveProperty(["properties", "x", "type"], "number");
    const validate = ajv.compile(schema);
    expect(validate({ x: 7 })).toBe(true);
    expect(validate({ x: "root" })).toBe(false);
  },
);

it("keeps referenced field types when root guidance alone exceeds the output budget", () => {
  const canonical = {
    type: "object",
    description: "Output guidance. ".repeat(1024),
    properties: { result: { $ref: "sub.json#/$defs/alias" } },
    $defs: {
      sub: {
        $id: "sub.json",
        $defs: {
          alias: { $ref: "sub.json#/$defs/leaf" },
          leaf: { type: "string" },
        },
      },
    },
  };
  const { schema, presentation } = compactAdvertisedOutputSchema(
    canonical,
    1024,
  );
  expect(presentation).toBe("reduced");
  expect(schemaBytes(schema)).toBeLessThanOrEqual(1024);
  expect(schema).toMatchObject({ properties: { result: { type: "string" } } });
});

it("keeps only property lists from draft 7 dependencies in a shallow object", () => {
  const schema = {
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    description: "notes".repeat(1024),
    definitions: {
      word: {
        type: "string",
        enum: Array.from({ length: 100 }, (_, i) => String(i)),
      },
    },
    properties: {
      flag: { type: "boolean" },
      value: { type: "string" },
      tag: { type: "string" },
    },
    dependencies: {
      flag: { properties: { value: { $ref: "#/definitions/word" } } },
      tag: ["value"],
    },
  };
  const full = validatorFor("draft-07").compile(schema);
  for (const budget of [500, 750]) {
    const compact = compactAdvertisedOutputSchema(schema, budget);
    expect(compact.presentation).toBe("reduced");
    expect(schemaBytes(compact.schema)).toBeLessThanOrEqual(budget);
    const check = validatorFor("draft-07").compile(compact.schema);
    expect(compact.schema).toMatchObject({
      properties: { value: { type: "string" } },
    });
    expect(compact.schema.dependencies).toEqual({ tag: ["value"] });
    for (const item of [
      { tag: "ok", value: "2", flag: true },
      { tag: "ok" },
      { flag: false, value: "7" },
    ])
      expect(check(item)).toBe(full(item));
  }
});
