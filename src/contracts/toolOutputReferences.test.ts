import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { expect, it } from "vitest";
import { z } from "zod";

import { drafts, validatorFor } from "./advertisedSchemaValidator.fixture.js";
import { toolContract } from "./toolContracts.js";
import { toolOutputSchemaWithMetadata } from "./toolSchemaMetadata.js";
import { RAW_ONLY_ARCHITECTURES } from "../domain/binaryTargetTypes.js";
import { createEvidence } from "../domain/evidence.js";

const projectedMetadata = (
  metadata: z.GlobalMeta,
  target: "draft-2020-12" | "draft-07" = "draft-2020-12",
) =>
  toolOutputSchemaWithMetadata({
    ...toolContract("binary_session"),
    outputSchema: z.looseObject({}).meta(metadata),
  })["~standard"].jsonSchema.output({ target });

it.each(drafts)(
  "advertises raw-only Evidence subject constraints in %s",
  (target) => {
    const advertised = toolOutputSchemaWithMetadata(
      toolContract("address_name"),
    )["~standard"].jsonSchema.output({ target });
    const validate = new AjvJsonSchemaValidator().getValidator(advertised);
    for (const architecture of RAW_ONLY_ARCHITECTURES) {
      const valid = createEvidence(
        {
          path: "/fixture/image.bin",
          sha256: "a".repeat(64),
          format: "raw-binary",
          architecture,
        },
        { id: "fixture", name: "Fixture", version: "1" },
        { operation: "address_name", parameters: {}, result: "entry" },
      );
      expect(validate(valid).valid, architecture).toBe(true);
      expect(
        validate({ ...valid, subject: { ...valid.subject, format: "pe" } })
          .valid,
        architecture,
      ).toBe(false);
    }
  },
);

it("keeps dialect-specific validators distinct after JSON schema serialization", () => {
  const contract = {
    ...toolContract("binary_session"),
    outputSchema: z.strictObject({ value: z.number().int().min(1).max(8) }),
  };
  const output = toolOutputSchemaWithMetadata(contract);
  const provider = new AjvJsonSchemaValidator();
  for (const target of drafts) {
    const projected = output["~standard"].jsonSchema.output({ target });
    const parsed = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(JSON.stringify(projected)));
    const validate = provider.getValidator(parsed);
    expect(validate({ value: 8 }).valid).toBe(true);
    expect(validate({ value: 9 }).valid).toBe(false);
    expect(validate({ value: 1.5 }).valid).toBe(false);
  }
});

it("preserves explicit schema identity and relative reference resolution", () => {
  const value = z.string();
  const canonical = z.strictObject({ value });
  const contract = {
    ...toolContract("binary_session"),
    outputSchema: canonical,
  };
  const projected = toolOutputSchemaWithMetadata(contract)[
    "~standard"
  ].jsonSchema.output({
    target: "draft-2020-12",
    libraryOptions: {
      override: (context: {
        readonly zodSchema: unknown;
        readonly jsonSchema: Record<string, unknown>;
      }) => {
        if (context.zodSchema !== value) return;
        delete context.jsonSchema.type;
        context.jsonSchema.$ref = "child.json";
      },
    },
  });
  const ajv = validatorFor();
  ajv.addSchema({ $id: "child.json", type: "string", minLength: 3 });
  const validate = ajv.compile(projected);
  expect(validate({ value: "abc" })).toBe(true);
  expect(validate({ value: "ab" })).toBe(false);

  const identified = toolOutputSchemaWithMetadata({
    ...contract,
    outputSchema: canonical.meta({ $id: "https://example.test/result" }),
  })["~standard"].jsonSchema.output({ target: "draft-2020-12" });
  expect(identified.$id).toBe("https://example.test/result");
  const explicit = ajv.compile(identified);
  expect(explicit({ value: "abc" })).toBe(true);
  expect(explicit({ value: 1 })).toBe(false);
});

const compileOutput = (
  canonical: z.ZodObject,
  target: (typeof drafts)[number],
) => {
  const advertised = toolOutputSchemaWithMetadata({
    ...toolContract("open_binary"),
    outputSchema: canonical,
  })["~standard"].jsonSchema.output({ target });
  return validatorFor(target).compile(advertised);
};
it.each(drafts)(
  "preserves refined numeric bounds and strict repeated objects through %s references",
  (target) => {
    const integer = z.number().int().nonnegative();
    const range = z
      .object({
        offset: integer.max(65535),
        length: integer.min(1),
        exclusive: integer.positive(),
      })
      .strict();
    const canonical = z.object({ before: range, after: range }).strict();
    const validate = compileOutput(canonical, target);
    const valid = {
      before: { offset: 0, length: 1, exclusive: 1 },
      after: { offset: 65535, length: 9007199254740991, exclusive: 1 },
    };
    const invalid: readonly unknown[] = [
      ...[
        { offset: -1 },
        { offset: 65536 },
        { offset: 0.5 },
        { length: 0 },
        { length: 9007199254740992 },
        { exclusive: 0 },
        { exclusive: -1 },
        { length: null },
        { unexpected: true },
      ].map((change) => ({ ...valid, before: { ...valid.before, ...change } })),
      { ...valid, before: { offset: 0, exclusive: 1 } },
      { ...valid, after: null },
      { ...valid, unexpected: true },
    ];
    expect(canonical.safeParse(valid).success).toBe(true);
    expect(validate(valid)).toBe(true);
    for (const sample of invalid) {
      expect(canonical.safeParse(sample).success).toBe(false);
      expect(validate(sample), JSON.stringify(sample)).toBe(false);
    }
  },
);

it.each(drafts)(
  "preserves layered native-selector string patterns through %s references",
  (target) => {
    const selector = z
      .string()
      .min(1)
      .regex(/^[^\0]*$/u)
      .regex(/^[^\s[\]]+$/u);
    const canonical = z.object({ before: selector, after: selector }).strict();
    const validate = compileOutput(canonical, target);
    for (const value of [
      "setFoo:",
      "dataTaskWithRequest:completionHandler:",
      "",
      "set\0Foo:",
      "bad selector:",
      "bad[selector]:",
    ]) {
      const sample = { before: value, after: "setFoo:" };
      expect(validate(sample)).toBe(canonical.safeParse(sample).success);
    }
  },
);

it.each(
  drafts.flatMap((target) =>
    (["const", "enum", "default", "examples"] as const).map((keyword) => ({
      target,
      keyword,
    })),
  ),
)(
  "keeps literal reference-looking data in $keyword from changing $target schema identity",
  ({ target, keyword }) => {
    const data = {
      payload: {
        $ref: "child.json",
        $id: "literal-id",
        $dynamicRef: "other.json",
      },
    };
    const annotation =
      keyword === "enum" || keyword === "examples" ? [data] : data;
    const canonical = z
      .strictObject({ payload: z.record(z.string(), z.string()) })
      .meta({ [keyword]: annotation });
    const advertised = toolOutputSchemaWithMetadata({
      ...toolContract("binary_session"),
      outputSchema: canonical,
    })["~standard"].jsonSchema.output({ target });
    expect(advertised.$id).toMatch(
      /^urn:rea:tool-output:sha256:[a-f0-9]{64}$/u,
    );
    expect(Reflect.get(advertised, keyword)).toEqual(annotation);
    const validate = new AjvJsonSchemaValidator().getValidator(
      JSON.parse(JSON.stringify(advertised)),
    );
    expect(validate(data).valid).toBe(true);
    expect(validate({ payload: 7 }).valid).toBe(false);
    expect(validate({ ...data, unexpected: true }).valid).toBe(false);
  },
);

it.each(drafts)(
  "preserves relative references reached through literal values in %s",
  (target) => {
    const projected = projectedMetadata(
      {
        $ref: "#/default/a~1b~0c%20value/0",
        default: { "a/b~c value": [{ $ref: "child.json" }] },
      },
      target,
    );
    expect(projected).not.toHaveProperty("$id");
    const ajv = validatorFor(target);
    ajv.addSchema({
      $id: "child.json",
      type: "object",
      properties: { value: { type: "string", minLength: 3 } },
      required: ["value"],
    });
    const validate = ajv.compile(projected);
    expect(validate({ value: "abc" })).toBe(true);
    expect(validate({ value: "ab" })).toBe(false);
  },
);

it.each(["const", "enum", "default", "examples", "$ref", "$id"])(
  "examines real schemas whose property name is %s",
  (name) => {
    const projected = projectedMetadata({
      type: "object",
      properties: { [name]: { $ref: "child.json" } },
    });
    expect(projected).not.toHaveProperty("$id");
    const ajv = validatorFor();
    ajv.addSchema({ $id: "child.json", type: "string", minLength: 3 });
    const validate = ajv.compile(projected);
    expect(validate({ [name]: "abc" })).toBe(true);
    expect(validate({ [name]: "ab" })).toBe(false);
  },
);

it("resolves local pointers against the containing identified resource", () => {
  const metadata = {
    type: "object",
    properties: {
      value: {
        $id: "https://example.test/nested.json",
        $ref: "#/default",
        default: { $ref: "child.json" },
      },
    },
  };
  const projected = projectedMetadata(metadata);
  expect(projected).not.toHaveProperty("$id");
  expect(projected.properties).toEqual(metadata.properties);
});

it.each(["#/missing", "#/%XX", "#/default/bad~2key"])(
  "keeps the existing base when a local pointer cannot be resolved: %s",
  ($ref) => {
    const projected = projectedMetadata({ $ref, default: { "bad~2key": {} } });
    expect(projected).not.toHaveProperty("$id");
  },
);

it("keeps reference discovery conservative for unknown schema vocabulary", () => {
  const projected = projectedMetadata({ "x-schema": { $ref: "child.json" } });
  expect(projected).not.toHaveProperty("$id");
});

it.each(["relative/", "https://example.test/nested.json"])(
  "preserves the base when a pointer crosses an intermediate $id: %s",
  ($id) => {
    const projected = projectedMetadata({
      $ref: "#/default/inner/target",
      default: {
        inner: {
          $id,
          target: { $ref: "#/other" },
          other: { type: "object" },
        },
      },
      other: {},
    });
    expect(projected).not.toHaveProperty("$id");
  },
);

it("does not synthesize an output base for duplicate embedded resource identifiers", () => {
  const projected = projectedMetadata({
    type: "object",
    properties: {
      before: { $id: "https://example.test/repeated", type: "string" },
      after: { $id: "https://example.test/repeated", type: "number" },
    },
  });
  expect(projected).not.toHaveProperty("$id");
});

it.each(["$dynamicRef", "$recursiveRef"])(
  "preserves the output base for %s",
  (keyword) => {
    const projected = projectedMetadata({
      type: "object",
      properties: { next: { [keyword]: "#" } },
    });
    expect(projected).not.toHaveProperty("$id");
  },
);

it("preserves embedded resource scope when inspecting references reached via absolute resource URIs", () => {
  const relativeInEmbeddedDefault = projectedMetadata({
    type: "object",
    properties: {
      holder: {
        $id: "https://example.test/nested.json",
        default: { $ref: "child.json" },
      },
      value: { $ref: "https://example.test/nested.json#/default" },
    },
  });
  expect(relativeInEmbeddedDefault).not.toHaveProperty("$id");

  const localInEmbeddedDefault = projectedMetadata({
    type: "object",
    properties: {
      holder: {
        $id: "https://example.test/nested.json",
        $defs: { ok: { type: "string" } },
        default: { $ref: "#/$defs/ok" },
      },
      value: { $ref: "https://example.test/nested.json#/default" },
    },
  });
  expect(localInEmbeddedDefault.$id).toMatch(
    /^urn:rea:tool-output:sha256:[a-f0-9]{64}$/u,
  );
});
