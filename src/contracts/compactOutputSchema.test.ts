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
import { presentOutputJsonSchema } from "./outputSchemaPresentation.js";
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

  it("preserves target resource scope when reducing properties referencing newly discovered embedded resources", () => {
    const canonical = {
      $id: "https://example.test/root.json",
      type: "object",
      $defs: {
        Wanted: { type: "string", enum: ["root"] },
        Child: {
          $id: "dir/child.json",
          default: {
            inner: {
              $id: "inner.json",
              $defs: {
                Alias: { $ref: "#/$defs/Wanted" },
                Wanted: { type: "number", minimum: 1 },
              },
            },
          },
        },
      },
      properties: {
        x: { $ref: "dir/inner.json#/$defs/Alias" },
        helper: { $ref: "dir/child.json#/default/inner" },
      },
      required: ["x"],
    };
    const { schema, presentation } = compactAdvertisedOutputSchema(
      canonical,
      4096,
    );
    expect(presentation).toBe("reduced");
    expect(schema).toHaveProperty("properties.x", {
      type: "number",
      minimum: 1,
    });
    const validate = ajv.compile(schema);
    expect(validate({ x: 42, helper: {} })).toBe(true);
    expect(validate({ x: "root", helper: {} })).toBe(false);
  });

  it("preserves target resource scope when reducing composition members from embedded resources", () => {
    const canonical = {
      $id: "https://example.test/root.json",
      type: "object",
      $defs: {
        Wanted: { type: "string", enum: ["root"] },
        Child: {
          $id: "dir/child.json",
          default: {
            inner: {
              $id: "inner.json",
              $defs: {
                Branch: {
                  type: "object",
                  properties: {
                    x: { $ref: "#/$defs/Wanted" },
                  },
                  required: ["x"],
                },
                Wanted: { type: "number", minimum: 1 },
              },
            },
          },
        },
      },
      anyOf: [
        { $ref: "dir/inner.json#/$defs/Branch" },
        {
          type: "object",
          properties: {
            helper: { $ref: "dir/child.json#/default/inner" },
          },
          required: ["helper"],
        },
      ],
    };
    const { schema, presentation } = compactAdvertisedOutputSchema(
      canonical,
      4096,
    );
    expect(presentation).toBe("reduced");
    expect(schema).toHaveProperty(["anyOf", 0, "properties", "x"], {
      type: "number",
      minimum: 1,
    });
    const validate = ajv.compile(schema);
    expect(validate({ x: 7 })).toBe(true);
    expect(validate({ x: "root" })).toBe(false);
  });

  it("preserves relative resource resolution when following references across relative embedded scopes", () => {
    const canonical = {
      type: "object",
      $defs: {
        Sub: {
          $id: "sub.json",
          $defs: {
            alias: { $ref: "sub.json#/$defs/leaf" },
            leaf: { type: "string", minLength: 1 },
          },
        },
      },
      properties: {
        x: { $ref: "sub.json#/$defs/alias" },
        helper: { $ref: "#/default/opaque" },
      },
      default: {
        opaque: { type: "string" },
      },
      required: ["x"],
    };
    const { schema, presentation } = compactAdvertisedOutputSchema(
      canonical,
      4096,
    );
    expect(presentation).toBe("reduced");
    expect(schema).toHaveProperty("properties.x", {
      type: "string",
      minLength: 1,
    });
    const validate = ajv.compile(schema);
    expect(validate({ x: "ok", helper: "a" })).toBe(true);
    expect(validate({ x: 123, helper: "a" })).toBe(false);
  });

  it("keeps root-relative references distinct from document-relative embedded resources when root has no $id", () => {
    const canonical = {
      type: "object",
      $defs: {
        Child: {
          $id: "child.json",
          type: "string",
        },
      },
      properties: {
        x: { $ref: "/__root__/child.json" },
        helper: { $ref: "#/default/opaque" },
      },
      default: {
        opaque: { type: "string" },
      },
    };
    const { schema, presentation } = compactAdvertisedOutputSchema(
      canonical,
      4096,
    );
    expect(presentation).toBe("reduced");
    expect(schema).toHaveProperty("properties.x", {});
    const validate = ajv.compile(schema);
    expect(validate({ x: 123, helper: "a" })).toBe(true);
  });

  it("keeps query-only references distinct from directory-relative query resources when root has no $id", () => {
    const canonical = {
      type: "object",
      $defs: {
        Child: {
          $id: "./?version=1",
          type: "string",
        },
        SameDocQuery: {
          $id: "?version=2",
          type: "string",
        },
      },
      properties: {
        x: { $ref: "?version=1" },
        y: { $ref: "?version=2" },
        helper: { $ref: "#/default/opaque" },
      },
      default: {
        opaque: { type: "string" },
      },
    };
    const { schema, presentation } = compactAdvertisedOutputSchema(
      canonical,
      4096,
    );
    expect(presentation).toBe("reduced");
    expect(schema).toHaveProperty("properties.x", {});
    expect(schema).toHaveProperty("properties.y", { type: "string" });
    const validate = ajv.compile(schema);
    expect(validate({ x: 123, y: "ok", helper: "a" })).toBe(true);
    expect(validate({ x: 123, y: 123, helper: "a" })).toBe(false);
  });

  it("leaves relative references that escape and re-enter the symbolic document directory unresolved", () => {
    for (const ref of [
      "../__root__/child.json",
      "sub/../../__root__/child.json",
      "%2e%2e/__root__/child.json",
    ]) {
      const canonical = {
        type: "object",
        $defs: {
          Child: {
            $id: "child.json",
            type: "string",
          },
        },
        properties: {
          x: { $ref: ref },
          helper: { $ref: "#/default/opaque" },
        },
        default: {
          opaque: { type: "string" },
        },
      };
      const { schema, presentation } = compactAdvertisedOutputSchema(
        canonical,
        4096,
      );
      expect(presentation).toBe("reduced");
      expect(schema).toHaveProperty("properties.x", {});
      const validate = ajv.compile(schema);
      expect(validate({ x: 123, helper: "a" })).toBe(true);
    }
  });

  it("isolates relative child identities inside an embedded resource whose external relative $id is unknown", () => {
    const canonical = {
      type: "object",
      properties: {
        parent: {
          $id: "../parent.json",
          $defs: {
            Child: {
              $id: "child.json",
              default: { type: "string", pattern: "(?=a)a" },
            },
          },
          $ref: "child.json#/default",
        },
        fromRoot: { $ref: "child.json#/default" },
      },
    };
    const { schema, presentation } = compactAdvertisedOutputSchema(
      canonical,
      4096,
    );
    expect(presentation).toBe("reduced");
    expect(schema).toHaveProperty("properties.parent", {
      type: "string",
      pattern: "(?=a)a",
    });
    expect(schema).toHaveProperty("properties.fromRoot", {});
    const presented = presentOutputJsonSchema({
      type: "object",
      properties: {
        parent: canonical.properties.parent,
      },
    });
    const parent = (
      presented.properties as Record<string, Record<string, unknown>>
    ).parent!;
    expect(parent.$ref).toBeUndefined();
    expect(parent.description).toEqual(expect.stringContaining("reduced form"));
  });

  it("matches owner-side references to embedded parent-traversal and scheme-relative $ids without colliding with document-dir resources", () => {
    for (const id of ["../child.json", "//example.test/dir/child.json"]) {
      const canonical = {
        type: "object",
        $defs: {
          Child: {
            $id: id,
            default: { type: "string", pattern: "(?=a)a" },
          },
          LocalChild: {
            $id: "child.json",
            default: { type: "number" },
          },
        },
        properties: {
          fromOwner: { $ref: `${id}#/default` },
          fromLocal: { $ref: "child.json#/default" },
        },
      };
      const presented = presentOutputJsonSchema(canonical);
      const props = presented.properties as Record<
        string,
        Record<string, unknown>
      >;
      expect(props.fromOwner!.$ref).toBeUndefined();
      expect(props.fromOwner!.description).toEqual(
        expect.stringContaining("reduced form"),
      );
      expect(props.fromLocal).toEqual({ $ref: "child.json#/default" });
    }
  });

  it("marks duplicate escaping relative $ids ambiguous and rejects sentinel or scheme-prefixed collisions", () => {
    const single = {
      type: "object",
      $defs: {
        First: {
          $id: "../dup.json",
          type: "string",
        },
        Sibling: {
          $id: "sub/other.json",
          $ref: "../../dup.json",
        },
      },
      properties: {
        x: { $ref: "../dup.json" },
        fromSibling: { $ref: "sub/other.json" },
        helper: { $ref: "#/default/opaque" },
      },
      default: {
        opaque: { type: "string" },
      },
    };
    const { schema: singleSchema, presentation: singlePresentation } =
      compactAdvertisedOutputSchema(single, 4096);
    expect(singlePresentation).toBe("reduced");
    expect(singleSchema).toHaveProperty("properties.x", { type: "string" });
    expect(singleSchema).toHaveProperty("properties.fromSibling", {
      type: "string",
    });

    const duplicate = {
      type: "object",
      $defs: {
        First: {
          $id: "../dup.json",
          type: "string",
        },
        Second: {
          $id: "sub/../../dup.json",
          type: "number",
        },
      },
      properties: {
        x: { $ref: "../dup.json" },
        helper: { $ref: "#/default/opaque" },
      },
      default: {
        opaque: { type: "string" },
      },
    };
    const { schema: dupSchema, presentation: dupPresentation } =
      compactAdvertisedOutputSchema(duplicate, 4096);
    expect(dupPresentation).toBe("reduced");
    expect(dupSchema).toHaveProperty("properties.x", {});

    for (const ref of ["../__up__/child.json", "https:child.json"]) {
      const canonical = {
        type: "object",
        $defs: {
          Child: {
            $id: "child.json",
            type: "string",
          },
        },
        properties: {
          x: { $ref: ref },
          helper: { $ref: "#/default/opaque" },
        },
        default: {
          opaque: { type: "string" },
        },
      };
      const { schema, presentation } = compactAdvertisedOutputSchema(
        canonical,
        4096,
      );
      expect(presentation).toBe("reduced");
      expect(schema).toHaveProperty("properties.x", {});
    }
  });

  it("preserves explicit ports in scheme-relative identities when root has no absolute $id", () => {
    for (const embeddedId of [
      "//example.test:443/child.json",
      "//example.test:80/child.json",
    ]) {
      const canonical = {
        type: "object",
        $defs: {
          Child: {
            $id: embeddedId,
            type: "string",
          },
        },
        properties: {
          wrongPort: { $ref: "//example.test/child.json" },
          exactPort: { $ref: embeddedId },
          helper: { $ref: "#/default/opaque" },
        },
        default: {
          opaque: { type: "string" },
        },
      };
      const { schema, presentation } = compactAdvertisedOutputSchema(
        canonical,
        4096,
      );
      expect(presentation).toBe("reduced");
      expect(schema).toHaveProperty("properties.wrongPort", {});
      expect(schema).toHaveProperty("properties.exactPort", { type: "string" });
    }
  });

  it("resolves relative embedded resources when root declares an empty-fragment $id '#'", () => {
    const presented = presentOutputJsonSchema({
      $id: "#",
      type: "object",
      $defs: {
        Child: {
          $id: "child.json",
          default: { type: "string", pattern: "(?=a)a" },
        },
      },
      properties: {
        x: { $ref: "child.json#/default" },
      },
    });
    const x = (presented.properties as Record<string, Record<string, unknown>>)
      .x!;
    expect(x.$ref).toBeUndefined();
    expect(x.description).toEqual(expect.stringContaining("reduced form"));
  });
});
