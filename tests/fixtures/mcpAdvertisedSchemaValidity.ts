import { Ajv2020 } from "ajv/dist/2020.js";
import { isRecord } from "../../src/kernel/isRecord.js";
import {
  jsonPointerSyntaxProblem,
  jsonPointerTokens,
} from "../../src/domain/jsonPointer.js";

import {
  schemaArrays as schemaArrayKeywords,
  schemaChildren as schemaChildKeywords,
  schemaMaps as schemaMapKeywords,
  schemaSubschemas,
} from "../../src/contracts/jsonSchemaKeywords.js";
import { arrayItemSchemaError } from "./mcpClientSchemaConstraints.js";

interface AdvertisedToolSchemas {
  readonly name: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown> | undefined;
}

export function advertisedSchemaErrors(
  tools: readonly AdvertisedToolSchemas[],
): string[] {
  const ajv = new Ajv2020({
    strict: false,
    validateFormats: false,
    addUsedSchema: false,
    validateSchema: false,
    inlineRefs: false,
    code: { optimize: false },
  });
  return tools.flatMap((tool) =>
    ["inputSchema", "outputSchema"].flatMap((kind) => {
      const schema =
        kind === "inputSchema" ? tool.inputSchema : tool.outputSchema;
      if (schema === undefined) return [];
      try {
        if (!ajv.validateSchema(schema))
          return [`${tool.name}.${kind}: ${ajv.errorsText(ajv.errors)}`];
        ajv.compile(schema);
        const clientError = arrayItemSchemaError(
          schema,
          `${tool.name}.${kind}`,
        );
        if (clientError !== undefined) return [clientError];
        return [];
      } catch (cause: unknown) {
        return [
          `${tool.name}.${kind}: ${cause instanceof Error ? cause.message : String(cause)}`,
        ];
      } finally {
        ajv.removeSchema();
      }
    }),
  );
}

export function resolveReference(schema: unknown, reference: string): unknown {
  if (!reference.startsWith("#")) return undefined;
  let pointer: string;
  try {
    pointer = decodeURIComponent(reference.slice(1));
  } catch {
    return undefined;
  }
  if (jsonPointerSyntaxProblem(pointer) !== null) return undefined;
  let value = schema;
  for (const key of jsonPointerTokens(pointer)) {
    if (
      typeof value !== "object" ||
      value === null ||
      !Object.hasOwn(value, key)
    )
      return undefined;
    value = Reflect.get(value, key);
  }
  return value;
}

export function recursiveReferences(
  tools: readonly AdvertisedToolSchemas[],
): string[] {
  return tools.flatMap((tool) =>
    (["inputSchema", "outputSchema"] as const).flatMap((kind) => {
      const schema = tool[kind];
      const found = new Set<string>();
      const visit = (node: unknown, active: readonly string[]): void => {
        if (!isRecord(node)) return;
        const reference = node.$ref;
        if (typeof reference === "string") {
          if (active.includes(reference)) found.add(reference);
          else
            visit(resolveReference(schema, reference), [...active, reference]);
        }
        for (const child of schemaSubschemas(node, {
          includeDefinitions: false,
        }))
          visit(child, active);
      };
      visit(schema, []);
      return [...found].map(
        (reference) => `${tool.name}.${kind}: ${reference}`,
      );
    }),
  );
}

export function localInputReferences(
  tools: readonly AdvertisedToolSchemas[],
): string[] {
  return tools.flatMap((tool) => {
    const references: string[] = [];
    const visit = (node: unknown, path: string): void => {
      if (!isRecord(node)) return;
      if (typeof node.$ref === "string") references.push(`${path}.$ref`);
      for (const [key, value] of Object.entries(node)) {
        if (schemaMapKeywords.has(key) && isRecord(value)) {
          for (const [name, schema] of Object.entries(value))
            visit(schema, `${path}.${key}.${name}`);
        } else if (
          Array.isArray(value) &&
          (schemaArrayKeywords.has(key) || schemaChildKeywords.has(key))
        ) {
          value.forEach((schema, index) =>
            visit(schema, `${path}.${key}[${index}]`),
          );
        } else if (schemaChildKeywords.has(key)) {
          visit(value, `${path}.${key}`);
        }
      }
    };
    visit(tool.inputSchema, `${tool.name}.inputSchema`);
    return references;
  });
}
