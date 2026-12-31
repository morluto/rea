import { expect, it } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import { geminiUnsupportedLiteral } from "../../../scripts/lib/gemini-schema-literals.mjs";

it("checks an explicitly referenced example as a schema while leaving unreferenced examples opaque", () => {
  const literal = { examples: [{ const: false }] };
  expect(geminiUnsupportedLiteral(literal)).toBeUndefined();
  const schema = { ...literal, $ref: "#/examples/0" };
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  expect(ajv.validateSchema(schema)).toBe(true);
  const validate = ajv.compile(schema);
  expect(validate(false)).toBe(true);
  expect(validate(true)).toBe(false);
  expect(geminiUnsupportedLiteral(schema)).toEqual({
    path: "$.examples[0].const",
    keyword: "const",
    reason: "boolean",
  });
});

it("preserves the inline schema keyword encounter order used by the native Gemini verifier", () => {
  const schema = { properties: { early: { enum: [""] } }, const: false };
  expect(geminiUnsupportedLiteral(schema)).toEqual({
    path: "$.properties.early.enum",
    keyword: "enum",
    reason: "empty-string",
  });
});

it("resolves nested local references against their own resource while retaining root-relative diagnostic locations", () => {
  const schema = {
    $id: "https://schemas.example/root.json",
    $defs: {
      child: {
        $id: "child.json",
        $ref: "#/examples/0",
        examples: [{ $ref: "#/default" }],
        default: { enum: ["named", ""] },
      },
    },
  };
  expect(geminiUnsupportedLiteral(schema)).toEqual({
    path: "$.$defs.child.default.enum",
    keyword: "enum",
    reason: "empty-string",
  });
});

it("terminates reference cycles and reports the first newly reached constraint at its source path", () => {
  const schema = {
    $ref: "#/examples/0",
    examples: [
      { $ref: "#/examples/1" },
      { $ref: "#/examples/0", properties: { chosen: { const: "" } } },
    ],
  };
  expect(geminiUnsupportedLiteral(schema)).toEqual({
    path: "$.examples[1].properties.chosen.const",
    keyword: "const",
    reason: "empty-string",
  });
});

it("uses decoded reference tokens and preserves the existing spelling of property names in diagnostic paths", () => {
  const schema = {
    examples: [{ properties: { "a/b~name": { const: false } } }],
    $ref: "#/examples/0/properties/a~1b~0name",
  };
  expect(geminiUnsupportedLiteral(schema)?.path).toBe(
    "$.examples[0].properties.a/b~name.const",
  );
});

it("leaves external, dynamic, anchor and ambiguous resource references unknown", () => {
  for (const reference of [
    { $ref: "https://schemas.example/external.json" },
    { $ref: "#anchor" },
    { $dynamicRef: "#/examples/0" },
  ])
    expect(
      geminiUnsupportedLiteral({ ...reference, examples: [{ const: false }] }),
    ).toBeUndefined();
  expect(
    geminiUnsupportedLiteral({
      $id: "https://schemas.example/root.json",
      $defs: {
        first: {
          $id: "child.json",
          $ref: "#/examples/0",
          examples: [{ const: false }],
        },
        second: { $id: "child.json", examples: [{ const: false }] },
      },
    }),
  ).toBeUndefined();
});

it("reports a boolean enum value when the enum also contains an empty string", () => {
  expect(geminiUnsupportedLiteral({ enum: [false, ""] })).toEqual({
    path: "$.enum",
    keyword: "enum",
    reason: "boolean",
  });
});

it("reports root-relative diagnostic paths when traversing references into newly discovered embedded resources", () => {
  const schema = {
    $id: "https://example.test/root.json",
    type: "object",
    $defs: {
      Child: {
        $id: "dir/child.json",
        default: {
          inner: {
            $id: "inner.json",
            $defs: {
              Branch: {
                properties: {
                  value: { const: false },
                },
              },
            },
          },
        },
      },
    },
    properties: {
      x: { $ref: "dir/inner.json#/$defs/Branch/properties/value" },
      helper: { $ref: "dir/child.json#/default/inner" },
    },
  };
  expect(geminiUnsupportedLiteral(schema)).toEqual({
    path: "$.$defs.Child.default.inner.$defs.Branch.properties.value.const",
    keyword: "const",
    reason: "boolean",
  });
});

it("checks local fragment references inside embedded resources whose external relative $id is unknown", () => {
  for (const id of ["../child.json", "//example.test/child.json"]) {
    expect(
      geminiUnsupportedLiteral({
        $defs: {
          child: {
            $id: id,
            $ref: "#/default",
            default: { enum: ["named", ""] },
          },
        },
      }),
    ).toEqual({
      path: "$.$defs.child.default.enum",
      keyword: "enum",
      reason: "empty-string",
    });
  }
});

it("checks constraints reached through relative embedded resources when root declares an empty $id", () => {
  for (const rootId of ["", "#"]) {
    expect(
      geminiUnsupportedLiteral({
        $id: rootId,
        $defs: {
          Child: {
            $id: "child.json",
            default: { enum: ["named", ""] },
          },
        },
        $ref: "child.json#/default",
      }),
    ).toEqual({
      path: "$.$defs.Child.default.enum",
      keyword: "enum",
      reason: "empty-string",
    });
  }
});

it("checks constraints in relative child resources beneath an embedded resource with an unknown relative $id", () => {
  for (const parentId of ["../parent.json", "//example.test/dir/parent.json"]) {
    expect(
      geminiUnsupportedLiteral({
        $defs: {
          parent: {
            $id: parentId,
            $defs: {
              Child: {
                $id: "child.json",
                default: { enum: ["named", ""] },
              },
            },
            $ref: "child.json#/default",
          },
        },
      }),
    ).toEqual({
      path: "$.$defs.parent.$defs.Child.default.enum",
      keyword: "enum",
      reason: "empty-string",
    });
  }
});

it("checks constraints reached by owner-side references to embedded parent-traversal and scheme-relative resources", () => {
  for (const [id, ref] of [
    ["../child.json", "../child.json#/default"],
    ["//example.test/child.json", "//example.test/child.json#/default"],
    ["//EXAMPLE.test/child.json", "//example.test/child.json#/default"],
    ["//EXAMPLE.test:443/child.json", "//example.test:443/child.json#/default"],
  ]) {
    expect(
      geminiUnsupportedLiteral({
        $defs: {
          child: {
            $id: id,
            default: { enum: ["named", ""] },
          },
        },
        properties: {
          x: { $ref: ref },
        },
      }),
    ).toEqual({
      path: "$.$defs.child.default.enum",
      keyword: "enum",
      reason: "empty-string",
    });
  }
});
