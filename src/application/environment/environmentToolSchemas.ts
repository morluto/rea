import type { JsonValue } from "../../domain/jsonValue.js";

export interface EnvironmentToolSchema {
  readonly type?: "string" | "number" | "object" | "array";
  readonly items?: EnvironmentToolSchema;
  readonly enum?: readonly string[];
  readonly const?: JsonValue;
  readonly properties?: Readonly<Record<string, EnvironmentToolSchema>>;
  readonly required?: readonly string[];
  readonly description?: string;
}

export const schemaBytes = (property: EnvironmentToolSchema): number => {
  const added = [
    property.items,
    property.enum,
    property.const,
    property.properties,
    property.required,
  ];
  return added.every((part) => part === undefined)
    ? 0
    : 6 * JSON.stringify(added).length;
};
