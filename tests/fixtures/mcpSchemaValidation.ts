import type {
  JsonSchemaType,
  JsonSchemaValidator,
} from "@modelcontextprotocol/client";
import {
  addFormats,
  AjvJsonSchemaValidator,
} from "@modelcontextprotocol/client/validators/ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";

export const SHARED_COMPILED_VALIDATORS = 32;
const sharedCompiledValidators = new Map<
  string,
  JsonSchemaValidator<unknown>
>();
const sharedCompiledValidator = (key: string): JsonSchemaValidator<unknown> => {
  let validator = sharedCompiledValidators.get(key);
  if (validator === undefined) {
    validator = compiledValidator(key);
    if (sharedCompiledValidators.size >= SHARED_COMPILED_VALIDATORS) {
      const oldest = sharedCompiledValidators.keys().next();
      if (oldest.done !== true) sharedCompiledValidators.delete(oldest.value);
    }
  } else sharedCompiledValidators.delete(key);
  sharedCompiledValidators.set(key, validator);
  return validator;
};

const compiledValidator = (key: string): JsonSchemaValidator<unknown> => {
  const schema = JSON.parse(key) as Record<string, unknown>;
  const provider =
    schema.$schema === undefined ||
    schema.$schema === "https://json-schema.org/draft/2020-12/schema"
      ? new AjvJsonSchemaValidator(
          addFormats(
            new Ajv2020({
              strict: false,
              validateFormats: true,
              validateSchema: false,
              allErrors: true,
              inlineRefs: false,
              code: { optimize: false },
            }),
          ),
        )
      : new AjvJsonSchemaValidator();
  return provider.getValidator(schema as JsonSchemaType);
};

export const createMcpSchemaValidation = () => {
  const sdkValidators = new Map<string, JsonSchemaValidator<unknown>>();
  const assertionValidators = new Map<string, ValidateFunction>();
  let meta: Ajv2020 | undefined;
  let errors: unknown = null;
  return {
    getValidator<T>(
      schema: JsonSchemaType | Readonly<Record<string, unknown>>,
    ): JsonSchemaValidator<T> {
      const key = JSON.stringify(schema);
      let validator = sdkValidators.get(key);
      if (validator === undefined) {
        let compiled: JsonSchemaValidator<unknown> | undefined;
        validator = (input) =>
          (compiled ??= sharedCompiledValidator(key))(input);
        sdkValidators.set(key, validator);
      }
      return validator as JsonSchemaValidator<T>;
    },
    assertions: {
      get errors() {
        return errors;
      },
      validateSchema(schema: Record<string, unknown>) {
        meta ??= new Ajv2020({
          strict: false,
          validateFormats: false,
          code: { optimize: false },
        });
        const valid = meta.validateSchema(schema);
        errors = meta.errors;
        return valid;
      },
      validate(schema: Record<string, unknown>, value: unknown) {
        const key = JSON.stringify(schema);
        let validator = assertionValidators.get(key);
        if (validator === undefined) {
          validator = new Ajv2020({
            strict: false,
            validateFormats: false,
            inlineRefs: false,
            code: { optimize: false },
          }).compile(JSON.parse(key));
          assertionValidators.set(key, validator);
        }
        const valid = validator(value);
        errors = validator.errors;
        return valid;
      },
    },
    clear() {
      sdkValidators.clear();
      assertionValidators.clear();
      meta?.removeSchema();
      errors = null;
    },
  };
};
