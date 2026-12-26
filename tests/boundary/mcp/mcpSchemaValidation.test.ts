import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it, vi } from "vitest";
import {
  createMcpSchemaValidation,
  SHARED_COMPILED_VALIDATORS,
} from "../../fixtures/mcpSchemaValidation.js";

it("loads meta-schemas only for schema checks and preserves their diagnostics", () => {
  const load = vi.spyOn(Ajv2020.prototype, "addMetaSchema");
  const validation = createMcpSchemaValidation();
  try {
    validation.getValidator({ type: "string" });
    validation.clear();
    expect(load).not.toHaveBeenCalled();

    const { assertions } = validation;
    expect(assertions.validateSchema({ type: "string", minLength: -1 })).toBe(
      false,
    );
    expect(assertions.errors).toContainEqual(
      expect.objectContaining({
        instancePath: "/minLength",
        keyword: "minimum",
      }),
    );
    expect(load).toHaveBeenCalled();
    load.mockClear();
    expect(assertions.validateSchema({ type: "string", minLength: 0 })).toBe(
      true,
    );
    expect(assertions.errors).toBeNull();
    expect(load).not.toHaveBeenCalled();
  } finally {
    load.mockRestore();
    validation.clear();
  }
});

it("compiles a listed tool's validator only when it first validates", () => {
  const compile = vi.spyOn(AjvJsonSchemaValidator.prototype, "getValidator");
  const validation = createMcpSchemaValidation();
  try {
    const listed = [
      { type: "string" },
      { type: "integer" },
      { type: "boolean" },
    ];
    const validators = listed.map((schema) => validation.getValidator(schema));
    expect(compile).not.toHaveBeenCalled();
    expect(validators[1]?.(7).valid).toBe(true);
    expect(validators[1]?.("seven").valid).toBe(false);
    expect(compile).toHaveBeenCalledTimes(1);
  } finally {
    compile.mockRestore();
    validation.clear();
  }
});

it("shares compiled validators across fixtures and evicts the least recently used", () => {
  const compile = vi.spyOn(AjvJsonSchemaValidator.prototype, "getValidator");
  const first = createMcpSchemaValidation();
  const second = createMcpSchemaValidation();
  const nonce = crypto.randomUUID();
  const schema = (index: number) => ({
    title: `${nonce}-${index}`,
    type: "integer",
  });
  try {
    expect(first.getValidator(schema(0))(1).valid).toBe(true);
    expect(compile).toHaveBeenCalledTimes(1);
    expect(second.getValidator(schema(0))("one").valid).toBe(false);
    first.clear();
    expect(first.getValidator(schema(0))(2).valid).toBe(true);
    expect(compile).toHaveBeenCalledTimes(1);

    for (let index = 1; index < SHARED_COMPILED_VALIDATORS; index += 1) {
      expect(first.getValidator(schema(index))(index).valid).toBe(true);
    }
    expect(compile).toHaveBeenCalledTimes(SHARED_COMPILED_VALIDATORS);
    const touch = createMcpSchemaValidation();
    expect(touch.getValidator(schema(0))(3).valid).toBe(true);
    touch.clear();
    expect(
      second.getValidator(schema(SHARED_COMPILED_VALIDATORS))(4).valid,
    ).toBe(true);
    expect(compile).toHaveBeenCalledTimes(SHARED_COMPILED_VALIDATORS + 1);
    const fresh = createMcpSchemaValidation();
    expect(fresh.getValidator(schema(0))(5).valid).toBe(true);
    expect(compile).toHaveBeenCalledTimes(SHARED_COMPILED_VALIDATORS + 1);
    expect(fresh.getValidator(schema(1))(6).valid).toBe(true);
    expect(compile).toHaveBeenCalledTimes(SHARED_COMPILED_VALIDATORS + 2);
    fresh.clear();
  } finally {
    compile.mockRestore();
    first.clear();
    second.clear();
  }
});

it("reuses equal schemas and recompiles changed schemas sharing an id", () => {
  const validation = createMcpSchemaValidation();
  try {
    const schema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "https://fixture.test/result",
      $defs: { value: { type: "string" as "string" | "integer" } },
      $ref: "#/$defs/value",
    };
    const first = validation.getValidator(schema);
    expect(validation.getValidator(structuredClone(schema))).toBe(first);
    expect(first("recorded").valid).toBe(true);
    expect(first(42).valid).toBe(false);
    expect(validation.assertions.validate(schema, "recorded")).toBe(true);
    expect(validation.assertions.validate(schema, 42)).toBe(false);

    schema.$defs.value.type = "integer";
    const changed = validation.getValidator(schema);
    expect(changed).not.toBe(first);
    expect(changed(42).valid).toBe(true);
    expect(changed("recorded").valid).toBe(false);
    expect(validation.assertions.validate(schema, 42)).toBe(true);
    expect(validation.assertions.validate(schema, "recorded")).toBe(false);

    validation.clear();
    expect(validation.getValidator(schema)).not.toBe(changed);
  } finally {
    validation.clear();
  }
});

it.each([
  "https://json-schema.org/draft/2020-12/schema",
  "https://json-schema.org/draft/2019-09/schema",
  "http://json-schema.org/draft-07/schema#",
])("preserves SDK format validation and references for %s", (dialect) => {
  const validation = createMcpSchemaValidation();
  try {
    const schema = {
      $schema: dialect,
      $defs: { address: { type: "string", format: "email" } },
      $ref: "#/$defs/address",
    } as const;
    const validator = validation.getValidator(schema);
    expect(validator("analyst@example.test").valid).toBe(true);
    expect(validator("invalid email").valid).toBe(false);
    expect(
      validation.assertions.validate(
        { type: "string", format: "email" },
        "invalid email",
      ),
    ).toBe(true);
    expect(
      validation.assertions.validateSchema({ type: "string", minLength: -1 }),
    ).toBe(false);
  } finally {
    validation.clear();
  }
});

it("owns nested schema values independently of later caller mutation", () => {
  const validation = createMcpSchemaValidation();
  try {
    const schema = { enum: [{ state: "recorded" }, { state: "other" }] };
    const originalSchema = structuredClone(schema);
    const original = validation.getValidator(schema);
    expect(validation.assertions.validate(schema, { state: "recorded" })).toBe(
      true,
    );
    schema.enum[0]!.state = "changed";
    const changed = validation.getValidator(schema);
    expect(original({ state: "recorded" }).valid).toBe(true);
    expect(original({ state: "changed" }).valid).toBe(false);
    expect(changed({ state: "changed" }).valid).toBe(true);
    expect(changed({ state: "recorded" }).valid).toBe(false);
    expect(
      validation.assertions.validate(originalSchema, { state: "recorded" }),
    ).toBe(true);
    expect(validation.assertions.validate(schema, { state: "recorded" })).toBe(
      false,
    );
    expect(validation.assertions.validate(schema, { state: "changed" })).toBe(
      true,
    );
  } finally {
    validation.clear();
  }
});
