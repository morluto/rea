import {
  COMPACT_SCHEMA_MAX_DEPTH,
  inlineWithinBudget,
  isSchemaObject,
  jsonValueSchema,
  pruneSchemaBeyondDepth,
  reduceToShallowProperties,
  schemaDepth,
  serializedBytes,
} from "./compactJsonSchema.js";
import { JsonSchemaReferences } from "./jsonSchemaReferences.js";

export type AdvertisedOutputSchemaPresentation = "inline" | "reduced";

export interface CompactOutputSchemaPresentation {
  readonly budgetBytes: number;
}

export interface CompactedOutputSchema {
  readonly schema: Record<string, unknown>;
  readonly presentation: AdvertisedOutputSchemaPresentation;
}

const OUTPUT_REDUCED_ANNOTATION =
  "Advertised in reduced form by the compact output schema profile; the server still validates complete canonical results.";

const COMPOSITION_KEYWORDS = ["oneOf", "anyOf", "allOf"] as const;
type CompositionKeyword = (typeof COMPOSITION_KEYWORDS)[number];

const compositionKeyword = (
  schema: Record<string, unknown>,
): CompositionKeyword | undefined =>
  COMPOSITION_KEYWORDS.find((keyword) => {
    const members = schema[keyword];
    return (
      Array.isArray(members) &&
      members.length > 0 &&
      members.every((member) => isSchemaObject(member))
    );
  });

const shallowCompositionMember = (
  member: Record<string, unknown>,
  references: JsonSchemaReferences,
): Record<string, unknown> | undefined => {
  let resolved = member;
  let scope = references.enter(member, references.rootScope);
  if (typeof member.$ref === "string") {
    const target = references.resolve(scope, member.$ref);
    if (target.kind !== "target" || !isSchemaObject(target.value))
      return undefined;
    resolved = target.value;
    scope = references.enter(resolved, target.scope);
  }
  if (
    scope === undefined ||
    (resolved.type !== "object" && !isSchemaObject(resolved.properties))
  )
    return jsonValueSchema();
  const reduced = reduceToShallowProperties(
    resolved,
    OUTPUT_REDUCED_ANNOTATION,
    references,
    { scope },
  );
  const own =
    typeof resolved.description === "string" ? resolved.description : undefined;
  delete reduced.description;
  if (own !== undefined) reduced.description = own;
  return reduced;
};

const reduceObjectComposition = (
  schema: Record<string, unknown>,
  keyword: CompositionKeyword,
  references: JsonSchemaReferences,
): Record<string, unknown> | undefined => {
  const members = schema[keyword];
  if (!Array.isArray(members)) return undefined;
  const reduced: Record<string, unknown>[] = [];
  for (const member of members) {
    if (!isSchemaObject(member)) return undefined;
    const shape = shallowCompositionMember(member, references);
    if (shape === undefined) return undefined;
    reduced.push(shape);
  }
  const description = [
    typeof schema.description === "string" ? schema.description : undefined,
    OUTPUT_REDUCED_ANNOTATION,
  ]
    .filter((text) => text !== undefined)
    .join(" ");
  return {
    ...(typeof schema.$schema === "string" ? { $schema: schema.$schema } : {}),
    ...(schema.type === "object" ? { type: "object" } : {}),
    ...(description === "" ? {} : { description }),
    [keyword === "allOf" ? "allOf" : "anyOf"]: reduced,
  };
};

const inlineOutput = (
  schema: Record<string, unknown>,
): CompactedOutputSchema => {
  const { $id: _id, $anchor: _anchor, ...advertised } = schema;
  return { schema: advertised, presentation: "inline" };
};

export const compactAdvertisedOutputSchema = (
  schema: Record<string, unknown>,
  budgetBytes: number,
): CompactedOutputSchema => {
  const references = new JsonSchemaReferences(schema);
  const inline = inlineWithinBudget(schema, budgetBytes, {
    stripAnnotations: true,
    references,
  });
  if (inline !== undefined && schemaDepth(inline) <= COMPACT_SCHEMA_MAX_DEPTH)
    return inlineOutput(inline);
  if (inline !== undefined) {
    const pruned = pruneSchemaBeyondDepth(inline);
    if (
      pruned !== undefined &&
      schemaDepth(pruned) <= COMPACT_SCHEMA_MAX_DEPTH &&
      serializedBytes(pruned) <= budgetBytes
    )
      return inlineOutput(pruned);
  }
  const keyword =
    schema.type === "object" && !isSchemaObject(schema.properties)
      ? compositionKeyword(schema)
      : undefined;
  const composed =
    keyword === undefined
      ? undefined
      : reduceObjectComposition(schema, keyword, references);
  if (
    composed !== undefined &&
    serializedBytes(composed) <= budgetBytes &&
    schemaDepth(composed) <= COMPACT_SCHEMA_MAX_DEPTH
  )
    return { schema: composed, presentation: "reduced" };
  const reduced =
    schema.type === "object" || isSchemaObject(schema.properties)
      ? reduceToShallowProperties(schema, OUTPUT_REDUCED_ANNOTATION, references)
      : jsonValueSchema();
  if (serializedBytes(reduced) <= budgetBytes)
    return { schema: reduced, presentation: "reduced" };
  if (
    "description" in reduced &&
    reduced.description !== OUTPUT_REDUCED_ANNOTATION
  ) {
    const fields = { ...reduced, description: OUTPUT_REDUCED_ANNOTATION };
    if (serializedBytes(fields) <= budgetBytes)
      return { schema: fields, presentation: "reduced" };
  }
  const minimal = reduceToShallowProperties(
    { type: "object" },
    OUTPUT_REDUCED_ANNOTATION,
  );
  return {
    schema:
      serializedBytes(minimal) <= budgetBytes ? minimal : jsonValueSchema(),
    presentation: "reduced",
  };
};

export const presentAdvertisedOutputSchema = (
  schema: Record<string, unknown>,
  compactPresentation: CompactOutputSchemaPresentation | undefined,
): Record<string, unknown> =>
  compactPresentation === undefined
    ? schema
    : compactAdvertisedOutputSchema(schema, compactPresentation.budgetBytes)
        .schema;
