import { describe, expect, it } from "vitest";
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";

import {
  ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
  advertisedSchemaPatterns,
  portablePatternViolations,
} from "./advertisedDialect.js";
import { advertiseToolInput } from "./advertisedTool.js";
import { compactAdvertisedOutputSchema } from "./compactOutputSchema.js";
import { presentInputJsonSchema } from "./inputSchemaPresentation.js";
import { presentOutputJsonSchema } from "./outputSchemaPresentation.js";
import { projectPortablePattern } from "./portablePattern.js";

const ALPHABET = [
  "a",
  "Z",
  "0",
  "7",
  "_",
  "-",
  "/",
  "\\",
  ".",
  "=",
  "+",
  "^",
  "$",
  "[",
  " ",
  "\t",
  "\n",
  "\r",
  "\0",
  " ",
  " ",
  "é",
  "😀",
  "\ud800",
  "A",
  "Q",
  "x",
  "c",
  "o",
  "n",
];

const samples = [
  "",
  "abc",
  ...ALPHABET,
  ...ALPHABET.flatMap((left) => ALPHABET.map((right) => left + right)),
  ...ALPHABET.map((last) => `x/${last}`),
];
const bmpSamples = samples.filter(
  (value) => !/[\u{10000}-\u{10FFFF}]/u.test(value),
);

const EXACT_SOURCES = new Set([
  "^[^^]+$",
  "^[^^a]+$",
  "^\\/",
  "^\\d+$",
  "^[A-Za-z0-9._-]+$",
]);

const SOURCES = [
  ["^[^^]+$", "abc"],
  ["^[^^a]+$", "Z"],
  ["^\\/", "/tmp"],
  ["^\\d+$", "0727"],
  ["^[A-Za-z0-9._-]+$", "module-name_1.js"],
  ["^-?\\d+$", "-27"],
  ["^[^\\s\\x5b\\x5d]+$", "name:"],
  ["^[^\\x00\\s\"']+(?: +[^\\x00\\s\"']+)*$", "adb-A1 (2)._adb._tcp"],
  ["^(?:....)*$", "aZ07"],
  ["^1\\.0\\.\\d+$", "1.0.22"],
  ["^\\x2F(?:[^\\x2F\\x5C]|$)", "/example"],
  ["^(?:\\/.*)?$", "/folder"],
  ["^[!#$%&'*+.^_`\\x7C~0-9A-Za-z\\x2D]+$", "x-auth#1"],
  ["^[\\t\\x20-\\x7e\\x80-\\xff]*$", "Aé"],
  ["^[\\w .:@\\x2f+\\x2d]+$", "A-1: work/path"],
  ["^https?:\\/\\/", "https://example.test/path"],
  ["^INVOKE_", "INVOKE_STATIC"],
  [
    "^[\\x01-\\x20]*(?:\\+|-)?(?:NaN|Infinity|(?:(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE](?:\\+|-)?\\d+)?[fFdD]?|0[xX](?:[\\da-fA-F]+(?:\\.[\\da-fA-F]*)?|\\.[\\da-fA-F]+)[pP](?:\\+|-)?\\d+[fFdD]?))[\\x01-\\x20]*$",
    " +0x1.9p-2F ",
  ],
  ["^[^\\0]*$", "abc😀"],
  ["^[^\\uD800-\\uDFFF]*$", "fox😀"],
  ["^[a-z0-9]+(?:-[a-z0-9]+)*(?![\\s\\S])", "demo-1"],
  ["^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)", "demo.txt"],
  ["^(?!\\.\\.?$)[^/]+$", "file.txt"],
  ["^[^]$", "😀"],
  ["a|^b|c$", "zzazz"],
  ["^\\p{L}+$", "éA"],
  ["^\\bcon\\b", "con test"],
  ["^a{2,1001}$", "a".repeat(1001)],
  ["^a{01}$", "a"],
  ["^(?:ab){0,02}$", "abab"],
  ["^(?<word>[a-z]+)-x$", "word-x"],
  ["^\\u0041\\u{42}\\cJ$", "AB\n"],
  ["^\\S\\W\\D$", "a-!"],
  ["^[\\S]$", "é"],
  ["^[^\\D]$", "7"],
  ["^é+$", "éé"],
] as const;

describe("portable pattern projection", () => {
  it.each(SOURCES)(
    "re-emits %s inside the grammar and its declared relation",
    (source, witness) => {
      const projection = projectPortablePattern(source);
      if (projection.kind === "unexpressible")
        throw new Error(`Expected a portable projection for /${source}/`);
      if (EXACT_SOURCES.has(source)) expect(projection.kind).toBe("exact");
      expect(portablePatternViolations(projection.pattern)).toEqual([]);
      const original = new RegExp(source, "u");
      const projected = new RegExp(projection.pattern, "u");
      expect(original.test(witness), "canonical witness").toBe(true);
      expect(projected.test(witness), "portable witness").toBe(true);
      for (const flags of ["", "v"]) {
        const mode = new RegExp(projection.pattern, flags);
        if (flags === "v" || !/[\u{10000}-\u{10FFFF}]/u.test(witness))
          expect(mode.test(witness), `portable witness /${flags}`).toBe(true);
        expect(
          bmpSamples
            .filter((value) => mode.test(value) !== projected.test(value))
            .map((value) => JSON.stringify(value)),
          `/${projection.pattern}/${flags}`,
        ).toEqual([]);
      }
      const differences = samples.filter(
        (value) => original.test(value) !== projected.test(value),
      );
      const violations =
        projection.kind === "exact"
          ? differences
          : differences.filter((value) => original.test(value));
      expect(violations.map((value) => JSON.stringify(value))).toEqual([]);
    },
  );

  it.each([
    "^(a)\\1$",
    "^(?<n>a)\\k<n>$",
    "^[]$",
    "^(?i:a)$",
    "^😀$",
    "^é😀+$",
    "^[😀]$",
    "^[a😀]+$",
    "^[\\u{1F600}-\\u{1F64F}]$",
    "^[^😀]$",
  ])("omits %s, which has no portable form", (source) => {
    expect(projectPortablePattern(source)).toEqual({
      kind: "unexpressible",
    });
  });

  it("keeps safe alternations and repeated classes expressible", () => {
    expect(projectPortablePattern("^(?:a|b)+$").kind).toBe("exact");
    expect(projectPortablePattern("^[éè]+$").kind).toBe("wider");
    expect(projectPortablePattern("^é(?:a|b)+$").kind).toBe("wider");
    const projected = projectPortablePattern("^[\\t\\x20-\\x7e\\x80-\\xff]*$");
    expect(projected).toEqual({
      kind: "wider",
      pattern: "^[^\\x00-\\x08\\x0a-\\x1f\\x7f]*$",
    });
    if (projected.kind === "unexpressible") throw new Error("Expected a form");
    const large = "A".repeat(8 * 1024 * 1024);
    for (const flags of ["", "u"])
      expect(new RegExp(projected.pattern, flags).test(large)).toBe(true);
  });
});

const lookAround = "^(?!con$)[a-z]+$";
const draft07 = new Ajv({ strict: false });
const draft2020 = new Ajv2020({ strict: false });

const PRESENTERS = [
  [
    "input",
    (schema: Record<string, unknown>) =>
      advertiseToolInput(
        undefined,
        presentInputJsonSchema(schema, () => undefined),
        { budgetBytes: ADVERTISED_INPUT_SCHEMA_MAX_BYTES },
      ).inputSchema,
  ],
  ["output", presentOutputJsonSchema],
] as const;

describe("advertised pattern presentation", () => {
  it.each(PRESENTERS)(
    "omits overlapping widened alternatives and preserves an exact %s sibling",
    (_kind, present) => {
      const widened = {
        alternatives: "^(?:é|è)+$",
        mixedClass: "^(?:é|[èa])+$",
        nestedGroup: "^(?:(?:é|è))+$",
      };
      const source = {
        type: "object",
        properties: Object.fromEntries(
          Object.entries({ ...widened, exact: "^(?:a|b)+$" }).map(
            ([name, pattern]) => [name, { type: "string", pattern }],
          ),
        ),
      };
      const schema = present(source);
      const original = draft07.compile(source);
      const validate = draft07.compile(schema);
      for (const name of Object.keys(widened)) {
        expect(schema).not.toHaveProperty(["properties", name, "pattern"]);
        expect(original({ [name]: "éè" }), name).toBe(true);
        expect(original({ [name]: "éèA" }), name).toBe(false);
        expect(validate({ [name]: "é".repeat(1000) + "A" }), name).toBe(true);
      }
      expect(validate({ exact: "abba" })).toBe(true);
      expect(validate({ exact: "abca" })).toBe(false);
    },
  );

  const property = (schema: Record<string, unknown>) => ({
    type: "object",
    properties: { name: schema },
  });

  it.each(PRESENTERS)(
    "keeps only widening around a widened %s pattern",
    (kind, present) => {
      const negated = present(
        property({ type: "string", not: { pattern: lookAround } }),
      );
      expect(negated).toEqual(property({ type: "string" }));
      expect(
        present(property({ type: "string", not: { pattern: "^\\d+$" } })),
      ).toEqual(
        property(
          kind === "input"
            ? { type: "string" }
            : { type: "string", not: { pattern: "^[0-9]+$" } },
        ),
      );
      expect(
        present(
          property({
            oneOf: [
              { type: "string", pattern: lookAround },
              { type: "string", pattern: "^con$" },
            ],
          }),
        ),
      ).toEqual(
        property({
          ...(kind === "input" ? { type: "string" } : {}),
          anyOf: [
            { type: "string", pattern: "^[a-z]+$" },
            { type: "string", pattern: "^con$" },
          ],
        }),
      );
    },
  );

  it.each(PRESENTERS)(
    "keeps %s negation sound across distinct reference scopes",
    (_kind, present) => {
      const cases = [
        {
          context: "named anchor",
          definition: { $anchor: "name" },
          ref: "#name",
        },
        {
          context: "embedded resource",
          definition: { $id: "name" },
          ref: "https://example.test/name",
        },
        {
          context: "current resource",
          definition: {},
          ref: "https://example.test/root#/$defs/name",
        },
      ];
      for (const { context, definition, ref } of cases) {
        const schema = {
          $id: "https://example.test/root",
          $defs: {
            name: { ...definition, type: "string", pattern: lookAround },
          },
          type: "object",
          properties: { name: { not: { $ref: ref } } },
        };
        const validate = new Ajv2020({ strict: false }).compile(
          present(schema),
        );
        expect(validate({ name: "con" }), context).toBe(true);
      }
    },
  );

  it.each(PRESENTERS)(
    "does not narrow %s through a dynamic reference",
    (_kind, present) => {
      const schema = {
        $defs: {
          name: { $dynamicAnchor: "name", type: "string", pattern: lookAround },
        },
        type: "object",
        properties: { name: { not: { $dynamicRef: "#name" } } },
      };
      const presented = present(schema);
      expect(JSON.stringify(presented)).not.toContain(lookAround);
      expect(
        (presented.properties as Record<string, unknown>).name,
      ).not.toHaveProperty("not");
    },
  );
});

describe("advertised pattern presentation through pointers", () => {
  it.each(PRESENTERS)(
    "keeps %s pointers valid into locations presentation may remove",
    (_kind, present) => {
      const widened = { type: "string", pattern: lookAround };
      const schema = {
        $defs: {
          choice: {
            oneOf: [
              { type: "string", pattern: "^\\s+$" },
              { type: "string", pattern: "^ok$" },
            ],
          },
          guard: { not: widened },
          gate: { if: widened, then: { type: "string" }, else: widened },
        },
        type: "object",
        properties: {
          choice: { $ref: "#/$defs/choice/oneOf/1" },
          negated: { $ref: "#/$defs/guard/not" },
          predicate: { $ref: "#/$defs/gate/if" },
          consequent: { $ref: "#/$defs/gate/then" },
          alternative: { $ref: "#/$defs/gate/else" },
        },
      };
      const validate = draft2020.compile(present(schema));
      expect(
        validate({
          choice: "ok",
          negated: "con",
          predicate: "y",
          consequent: "z",
          alternative: "w",
        }),
      ).toBe(true);
    },
  );

  it.each(PRESENTERS)(
    "reads %s pointer segments by schema position, not by spelling",
    (_kind, present) => {
      const widened = { type: "string", pattern: lookAround };
      const schema = {
        $defs: { properties: { not: widened }, items: { not: widened } },
        type: "object",
        properties: {
          first: { $ref: "#/$defs/properties/not" },
          second: { $ref: "#/$defs/items/not" },
        },
      };
      const validate = draft2020.compile(present(schema));
      expect(validate({ first: "con", second: "con" })).toBe(true);
    },
  );
});

it.each(PRESENTERS)(
  "keeps %s pointers valid into unevaluated keywords lost evaluation removes",
  (_kind, present) => {
    const schema = {
      $defs: {
        guard: {
          if: { pattern: lookAround },
          then: { type: "string" },
          unevaluatedProperties: { type: "string" },
          unevaluatedItems: { type: "string" },
        },
      },
      type: "object",
      properties: {
        props: { $ref: "#/$defs/guard/unevaluatedProperties" },
        items: { $ref: "#/$defs/guard/unevaluatedItems" },
      },
    };
    const validate = draft2020.compile(present(schema));
    expect(validate({ props: "a", items: "b" })).toBe(true);
  },
);

it.each(PRESENTERS)(
  "keeps %s pointers valid into draft-07 reference siblings relaxation removes",
  (_kind, present) => {
    const schema = {
      $schema: "http://json-schema.org/draft-07/schema#",
      definitions: {
        word: { $id: "https://example.test/word", type: "object" },
      },
      type: "object",
      properties: {
        a: {
          $ref: "https://example.test/word",
          properties: { kept: { type: "string" } },
        },
        b: { $ref: "#/properties/a/properties/kept" },
        name: { type: "string", pattern: lookAround },
      },
    };
    const validate = draft07.compile(present(schema));
    expect(validate({ a: {}, b: "x", name: "con" })).toBe(true);
  },
);

it.each(PRESENTERS)(
  "keeps %s chained pointers valid into removed draft-07 literal siblings",
  (_kind, present) => {
    const schema = {
      $schema: "http://json-schema.org/draft-07/schema#",
      definitions: { word: { type: "object" } },
      type: "object",
      properties: {
        a: {
          $ref: "#/definitions/word",
          properties: { kept: { type: "string" } },
        },
        b: {
          $ref: "#/properties/a/properties/kept",
          const: { type: "string" },
        },
        c: { $ref: "#/properties/b/const" },
        name: { type: "string", pattern: lookAround },
      },
    };
    const validate = draft07.compile(present(schema));
    expect(validate({ a: {}, b: "x", c: "y", name: "con" })).toBe(true);
  },
);

describe("advertised pattern presentation through collapsing unions", () => {
  it.each(PRESENTERS)(
    "keeps %s pointers valid into a boolean anyOf that collapses",
    (_kind, present) => {
      const schema = {
        $defs: {
          flags: {
            anyOf: [
              { type: "boolean", pattern: "^\\s+$" },
              { type: "boolean" },
            ],
          },
        },
        type: "object",
        properties: { flag: { $ref: "#/$defs/flags/anyOf/0" } },
      };
      const validate = draft2020.compile(present(schema));
      expect(validate({ flag: true })).toBe(true);
    },
  );

  it.each(PRESENTERS)(
    "keeps %s pointers valid into a union whose relaxed reference becomes boolean",
    (_kind, present) => {
      const schema = {
        $defs: {
          flags: { anyOf: [{ type: "boolean" }, { type: "boolean" }] },
          outer: {
            anyOf: [
              { $ref: "#/$defs/flags/anyOf/0", type: "boolean" },
              { type: "boolean" },
            ],
          },
        },
        type: "object",
        properties: {
          item: { $ref: "#/$defs/outer/anyOf/1" },
          name: { type: "string", pattern: lookAround },
        },
      };
      const validate = draft2020.compile(present(schema));
      expect(validate({ item: true, name: "con" })).toBe(true);
    },
  );

  it.each(PRESENTERS)(
    "keeps %s pointers valid into a union whose resource reference relaxes",
    (_kind, present) => {
      const schema = {
        $defs: {
          bool: { $id: "https://example.test/bool", type: "boolean" },
          flags: {
            anyOf: [
              { $ref: "https://example.test/bool", type: "boolean" },
              { type: "boolean", pattern: "^\\s+$" },
            ],
          },
        },
        type: "object",
        properties: { flag: { $ref: "#/$defs/flags/anyOf/0" } },
      };
      const validate = draft2020.compile(present(schema));
      expect(validate({ flag: true })).toBe(true);
    },
  );

  it.each(PRESENTERS)(
    "does not collapse %s draft-07 references with ignored literal siblings",
    (_kind, present) => {
      const schema = {
        $schema: "http://json-schema.org/draft-07/schema#",
        definitions: {
          word: { $id: "https://example.test/word", type: "string" },
          count: { $id: "https://example.test/count", type: "number" },
        },
        type: "object",
        properties: {
          value: {
            oneOf: [
              { $ref: "https://example.test/word", const: true },
              { $ref: "https://example.test/count", const: false },
            ],
          },
          name: { type: "string", pattern: lookAround },
        },
      };
      const create = () =>
        new Ajv({ strict: false, ignoreKeywordsWithRef: true });
      const canonical = create().compile(schema);
      const validate = create().compile(present(schema));
      for (const value of ["word", 1]) {
        expect(canonical({ value })).toBe(true);
        expect(validate({ value })).toBe(true);
      }
    },
  );

  it("relaxes references to nonportable schemas inside literal output data", () => {
    const literal = { type: "string", pattern: "^\\d+$" };
    const schema = presentOutputJsonSchema({
      $ref: "#/default",
      default: literal,
    });
    expect(schema.default).toEqual(literal);
    expect(schema).not.toHaveProperty("$ref");
  });
});

describe("output pattern normalization for non-subschema reference containers", () => {
  it("normalizes non-portable patterns referenced in custom containers before compaction", () => {
    const canonical = {
      type: "object",
      components: {
        schemas: {
          Name: { type: "string", pattern: lookAround },
          Clean: { type: "string", pattern: "^[a-z]+$" },
        },
      },
      "x-defs": {
        Digits: { type: "string", pattern: "^\\d+$" },
      },
      properties: {
        name: { $ref: "#/components/schemas/Name" },
        digits: { $ref: "#/x-defs/Digits" },
        clean: { $ref: "#/components/schemas/Clean" },
      },
      required: ["name", "digits", "clean"],
    };
    const presented = presentOutputJsonSchema(canonical);
    expect(presented).not.toHaveProperty(["properties", "name", "$ref"]);
    expect(presented).not.toHaveProperty(["properties", "digits", "$ref"]);
    expect(presented).toHaveProperty(["properties", "clean"], {
      $ref: "#/components/schemas/Clean",
    });
    expect(presented.components).toEqual(canonical.components);
    expect(presented["x-defs"]).toEqual(canonical["x-defs"]);

    const compacted = compactAdvertisedOutputSchema(presented, 4096);
    const violations = advertisedSchemaPatterns(compacted.schema).flatMap(
      ({ pattern }) => portablePatternViolations(pattern),
    );
    expect(violations).toEqual([]);
    const validate = draft2020.compile(compacted.schema);
    expect(validate({ name: "con", digits: "123", clean: "abc" })).toBe(true);
    expect(validate({ name: "abc", digits: "123", clean: "123" })).toBe(false);
  });

  it("preserves the identity fast path for standard subschema references named like literal keywords", () => {
    const canonical = {
      type: "object",
      $defs: {
        default: { type: "string", pattern: "^[a-z]+$" },
      },
      definitions: {
        examples: { type: "integer" },
      },
      anyOf: [{ type: "object" }],
      items: [{ type: "string" }],
      properties: {
        const: { $ref: "#/$defs/default" },
        enum: { $ref: "#/definitions/examples" },
        alias: { $ref: "#/properties/const" },
        branch: { $ref: "#/anyOf/0" },
        tupleItem: { $ref: "#/items/0" },
      },
    };
    expect(presentOutputJsonSchema(canonical)).toBe(canonical);
  });

  it("normalizes numeric object keys under non-array schema children", () => {
    const canonical = {
      type: "object",
      $defs: {
        default: {
          additionalProperties: {
            "0": { type: "string", pattern: lookAround },
          },
        },
      },
      properties: {
        value: { $ref: "#/$defs/default/additionalProperties/0" },
      },
      required: ["value"],
    };
    const presented = presentOutputJsonSchema(canonical);
    expect(presented).not.toHaveProperty(["properties", "value", "$ref"]);
    expect(presented).toHaveProperty(
      ["properties", "value", "description"],
      expect.stringContaining("reduced form"),
    );

    const compacted = compactAdvertisedOutputSchema(presented, 4096);
    const violations = advertisedSchemaPatterns(compacted.schema).flatMap(
      ({ pattern }) => portablePatternViolations(pattern),
    );
    expect(violations).toEqual([]);
    const validate = draft2020.compile(compacted.schema);
    expect(validate({ value: "con" })).toBe(true);
    expect(validate({ value: "abc" })).toBe(true);
  });

  it.each(["with-root-id", "relative-only"] as const)(
    "reduces references to embedded resources removed with opaque conditionals (%s)",
    (mode) => {
      const canonical = {
        ...(mode === "with-root-id"
          ? { $id: "https://example.test/root.json" }
          : {}),
        type: "object",
        components: {
          schemas: {
            NonPortable: { type: "string", pattern: lookAround },
          },
        },
        if: {
          properties: {
            kind: { $ref: "#/components/schemas/NonPortable" },
          },
        },
        then: {
          $id: "branch.json",
          type: "string",
        },
        properties: {
          kind: { type: "string" },
          outside: { $ref: "branch.json" },
        },
      };
      const presented = presentOutputJsonSchema(canonical);
      expect(presented).not.toHaveProperty("if");
      expect(presented).not.toHaveProperty("then");
      expect(presented).not.toHaveProperty(["properties", "outside", "$ref"]);
      expect(presented).toHaveProperty(
        ["properties", "outside", "description"],
        expect.stringContaining("reduced form"),
      );
      const validate = new Ajv2020({ strict: false }).compile(presented);
      expect(validate({ kind: "con", outside: "abc" })).toBe(true);
    },
  );

  it("preserves root named-anchor contracts when non-subschema references contain no non-portable patterns", () => {
    const canonical = {
      $ref: "#Result",
      $defs: {
        Result: {
          $anchor: "Result",
          type: "object",
          properties: {
            ok: { type: "boolean" },
          },
          required: ["ok"],
          additionalProperties: false,
        },
        Unused: {
          $ref: "#/components/schemas/Clean",
        },
      },
      components: {
        schemas: {
          Clean: { type: "string", pattern: "^[a-z]+$" },
        },
      },
    };
    const presented = presentOutputJsonSchema(canonical);
    expect(presented).toBe(canonical);
    expect(presented.$ref).toBe("#Result");
    const validate = new Ajv2020({ strict: false }).compile(presented);
    expect(validate({ ok: true })).toBe(true);
    expect(validate({})).toBe(false);
    expect(validate({ ok: "yes" })).toBe(false);
  });

  it("preserves root named-anchor contracts while rewriting exact patterns when non-subschema targets are portable", () => {
    const canonical = {
      $ref: "#Result",
      $defs: {
        Result: {
          $anchor: "Result",
          type: "object",
          properties: {
            code: { type: "string", pattern: "^\\d+$" },
          },
          required: ["code"],
          additionalProperties: false,
        },
        Unused: {
          $ref: "#/components/schemas/Clean",
        },
      },
      components: {
        schemas: {
          Clean: { type: "string", pattern: "^[a-z]+$" },
        },
      },
    };
    const presented = presentOutputJsonSchema(canonical);
    expect(presented.$ref).toBe("#Result");
    expect(presented).toHaveProperty(
      ["$defs", "Result", "properties", "code", "pattern"],
      "^[0-9]+$",
    );
    const validate = new Ajv2020({ strict: false }).compile(presented);
    expect(validate({ code: "123" })).toBe(true);
    expect(validate({ code: "abc" })).toBe(false);
    expect(validate({})).toBe(false);
  });

  it("still normalizes non-portable patterns under removable non-subschema targets", () => {
    const canonical = {
      type: "object",
      $defs: {
        gate: {
          if: { type: "string" },
          then: {
            default: {
              bad: { type: "string", pattern: lookAround },
            },
          },
        },
      },
      properties: {
        value: { $ref: "#/$defs/gate/then/default/bad" },
      },
      required: ["value"],
    };
    const presented = presentOutputJsonSchema(canonical);
    expect(presented).not.toHaveProperty(["properties", "value", "$ref"]);
    const compacted = compactAdvertisedOutputSchema(presented, 4096);
    const violations = advertisedSchemaPatterns(compacted.schema).flatMap(
      ({ pattern }) => portablePatternViolations(pattern),
    );
    expect(violations).toEqual([]);
    const validate = new Ajv2020({ strict: false }).compile(compacted.schema);
    expect(validate({ value: "con" })).toBe(true);
  });

  it("normalizes non-portable patternProperties keys under removable non-subschema targets", () => {
    const canonical = {
      type: "object",
      $defs: {
        gate: {
          if: { type: "string" },
          then: {
            "x-defs": {
              Bad: {
                type: "object",
                patternProperties: {
                  [lookAround]: { type: "string" },
                },
              },
            },
          },
        },
      },
      properties: {
        value: { $ref: "#/$defs/gate/then/x-defs/Bad" },
      },
      required: ["value"],
    };
    const presented = presentOutputJsonSchema(canonical);
    expect(presented).not.toHaveProperty(["properties", "value", "$ref"]);
    const compacted = compactAdvertisedOutputSchema(presented, 4096);
    const violations = advertisedSchemaPatterns(compacted.schema).flatMap(
      ({ pattern }) => portablePatternViolations(pattern),
    );
    expect(violations).toEqual([]);
    const validate = new Ajv2020({ strict: false }).compile(compacted.schema);
    expect(validate({ value: { con: "ok" } })).toBe(true);
  });
});
