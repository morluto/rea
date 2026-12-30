import { readFileSync } from "node:fs";
import { inject, type ProvidedContext } from "vitest";

import { isRecord } from "../../src/kernel/isRecord.js";

declare module "vitest" {
  export interface ProvidedContext {
    readonly canonicalSchemaFiles?: readonly (readonly [string, string])[];
  }
}

const storedProjections = (
  files: NonNullable<ProvidedContext["canonicalSchemaFiles"]>,
) => {
  const paths = new Map(files);
  const projection = (name: string, field: "output" | "input") => {
    const path = paths.get(name);
    if (path === undefined) throw new Error(`No tool contract named ${name}`);
    return () => {
      const data: unknown = JSON.parse(readFileSync(path, "utf8"));
      const schema = isRecord(data) ? data[field] : undefined;
      if (!isRecord(schema))
        throw new Error(`Missing canonical ${field} schema for ${name}`);
      return schema;
    };
  };
  return {
    outputProjection: (name: string) => projection(name, "output"),
    canonicalInputSchema: (name: string) => projection(name, "input")(),
  };
};

const files = inject("canonicalSchemaFiles");
const { outputProjection, canonicalInputSchema } =
  files === undefined
    ? await import("./canonicalSchemaSource.js")
    : storedProjections(files);
export { canonicalInputSchema };

export const canonicalOutputSchema = (name: string): Record<string, unknown> =>
  outputProjection(name)();

export const lazyCanonicalToolDefinition = <
  Tool extends { readonly name: string },
>(
  tool: Tool,
) => {
  const project = outputProjection(tool.name);
  let definition:
    | (Tool & { outputSchema: Record<string, unknown> })
    | undefined;
  return () => (definition ??= { ...tool, outputSchema: project() });
};

export const withCanonicalOutputSchema = <
  Tool extends { readonly name: string },
>(
  tool: Tool,
) => lazyCanonicalToolDefinition(tool)();
