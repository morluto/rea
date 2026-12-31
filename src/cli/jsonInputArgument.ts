import { z } from "zod";

import { jsonDocumentText } from "../domain/schemaConstraints.js";

const JSON_SCHEMA_DIALECT = "$schema";
const wrapperTypes = new Set([
  "optional",
  "nonoptional",
  "nullable",
  "default",
  "prefault",
  "readonly",
  "catch",
]);

const innerSchema = (schema: z.ZodType): z.ZodType | undefined => {
  if (!("unwrap" in schema) || typeof schema.unwrap !== "function")
    return undefined;
  const inner: unknown = schema.unwrap();
  return inner instanceof z.ZodType ? inner : undefined;
};

const documentType = (schema: z.ZodType): string => {
  let current = schema;
  for (;;) {
    const type = current._zod.def.type;
    if (!wrapperTypes.has(type)) return type;
    const inner = innerSchema(current);
    if (inner === undefined) return type;
    current = inner;
  }
};

export const jsonInputContentSchema = (
  schema: z.ZodType,
): Record<string, unknown> | undefined => {
  let converted: Record<string, unknown>;
  try {
    converted = z.toJSONSchema(schema, {
      io: "input",
      unrepresentable: "any",
    }) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const content = { ...converted };
  delete content[JSON_SCHEMA_DIALECT];
  if (Object.keys(content).length > 0) return content;
  const type = documentType(schema);
  return type === "unknown" || type === "any" ? {} : undefined;
};

export const jsonInputArgument = (
  description: string,
  schema: z.ZodType,
  argument = z.string(),
): z.ZodString => {
  return jsonDocumentText(
    argument.describe(description),
    jsonInputContentSchema(schema),
  );
};
