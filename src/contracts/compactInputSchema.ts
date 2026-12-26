import {
  ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
  hasAdvertisedInputDialectViolation,
} from "./advertisedDialect.js";
import {
  defaultGuidance,
  projectToAdvertisedDialect,
} from "./advertisedDialectProjection.js";
import {
  COMPACT_SCHEMA_MAX_DEPTH,
  inlineWithinBudget,
  isSchemaObject,
  pruneSchemaBeyondDepth,
  reduceToShallowProperties,
  resolveRootProperty,
  schemaDepth,
  serializedBytes,
} from "./compactJsonSchema.js";
import { rootUnionSchemaForReduction } from "./inputSchemaPresentation.js";
import { JsonSchemaReferences } from "./jsonSchemaReferences.js";
import { fallbackPropertyDescription } from "./propertyFallbackDescriptions.js";

export type AdvertisedInputSchemaPresentation = "inline" | "reduced";

export interface CompactInputSchemaPresentation {
  readonly budgetBytes: number;
}

export interface CompactedInputSchema {
  readonly schema: Record<string, unknown>;
  readonly presentation: AdvertisedInputSchemaPresentation;
  readonly guidance: readonly string[];
}

const INPUT_EXPANSION_MAX_BYTES = 13 * 1024;

const INPUT_REDUCED_ANNOTATION =
  "Advertised in reduced form by the compact input schema profile; the server still validates complete canonical inputs.";

const retainRootPropertyGuidance = (
  schema: Record<string, unknown>,
  stripped: Record<string, unknown>,
): Record<string, unknown> => {
  if (
    !isSchemaObject(schema.properties) ||
    !isSchemaObject(stripped.properties)
  )
    return stripped;
  const source = schema.properties.detail;
  const kept = stripped.properties.detail;
  if (
    !isSchemaObject(source) ||
    !isSchemaObject(kept) ||
    typeof source.description !== "string"
  )
    return stripped;
  const properties = {
    ...stripped.properties,
    detail: { ...kept, description: source.description },
  };
  return { ...stripped, properties };
};

const INPUT_PRUNED_GUIDANCE =
  "Nested fields past the advertised schema depth are omitted; the server validates the complete input.";

const EXAMPLE_GUIDANCE_MAX_BYTES = 1024;

const exampleGuidance = (
  schema: Record<string, unknown>,
): readonly string[] => {
  if (!Array.isArray(schema.examples)) return [];
  const [smallest] = schema.examples
    .map((example) => JSON.stringify(example))
    .filter((text): text is string => typeof text === "string")
    .map((text) => ({ text, bytes: Buffer.byteLength(text, "utf8") }))
    .sort((left, right) => left.bytes - right.bytes);
  return smallest !== undefined && smallest.bytes <= EXAMPLE_GUIDANCE_MAX_BYTES
    ? [`Example arguments: ${smallest.text}`]
    : [];
};

const isAuthoredDescription = (name: string, property: unknown): boolean =>
  !isSchemaObject(property) ||
  property.description !== fallbackPropertyDescription(name, property);

const canonicalDefaultGuidance = (
  schema: Record<string, unknown>,
  references: JsonSchemaReferences,
): readonly string[] =>
  defaultGuidance(schema, (property) =>
    resolveRootProperty(property, references),
  );

const fitsInline = (
  schema: Record<string, unknown>,
  budgetBytes: number,
): boolean =>
  serializedBytes(schema) <= budgetBytes &&
  schemaDepth(schema) <= COMPACT_SCHEMA_MAX_DEPTH &&
  !hasAdvertisedInputDialectViolation(schema, {
    skipRootBounds: budgetBytes <= ADVERTISED_INPUT_SCHEMA_MAX_BYTES,
  });

export const compactAdvertisedInputSchema = (
  schema: Record<string, unknown>,
  budgetBytes: number,
): CompactedInputSchema => {
  const references = new JsonSchemaReferences(schema);
  const expanded = inlineWithinBudget(schema, INPUT_EXPANSION_MAX_BYTES, {
    stripAnnotations: true,
    references,
  });
  const inline =
    expanded === undefined
      ? undefined
      : projectToAdvertisedDialect(
          retainRootPropertyGuidance(schema, expanded),
        );
  const defaults = canonicalDefaultGuidance(schema, references);
  if (inline !== undefined && fitsInline(inline.schema, budgetBytes))
    return {
      ...inline,
      guidance: [...inline.guidance, ...defaults],
      presentation: "inline",
    };
  if (inline !== undefined) {
    const pruned = pruneSchemaBeyondDepth(inline.schema);
    if (pruned !== undefined && fitsInline(pruned, budgetBytes))
      return {
        schema: pruned,
        guidance: [
          ...inline.guidance,
          ...defaults,
          INPUT_PRUNED_GUIDANCE,
          ...exampleGuidance(schema),
        ],
        presentation: "inline",
      };
  }
  const reductionSource =
    expanded === undefined
      ? schema
      : rootUnionSchemaForReduction(schema, references, budgetBytes);
  for (const [keepScalarRules, keepDescription] of [
    [true, () => true],
    [true, isAuthoredDescription],
    [false, () => true],
  ] as const) {
    const reduced = projectToAdvertisedDialect(
      reduceToShallowProperties(
        reductionSource,
        INPUT_REDUCED_ANNOTATION,
        references,
        keepScalarRules,
        keepDescription,
      ),
    );
    if (serializedBytes(reduced.schema) <= budgetBytes)
      return {
        ...reduced,
        guidance: [
          ...reduced.guidance,
          ...defaults,
          ...exampleGuidance(schema),
        ],
        presentation: "reduced",
      };
  }
  return {
    ...projectToAdvertisedDialect(
      reduceToShallowProperties({ type: "object" }, INPUT_REDUCED_ANNOTATION),
    ),
    presentation: "reduced",
  };
};

const compacted = new WeakMap<object, Map<number, CompactedInputSchema>>();

export const presentAdvertisedInput = (
  schema: Record<string, unknown>,
  compactPresentation: CompactInputSchemaPresentation,
): Pick<CompactedInputSchema, "schema" | "guidance"> => {
  const { budgetBytes } = compactPresentation;
  let byBudget = compacted.get(schema);
  if (byBudget === undefined) compacted.set(schema, (byBudget = new Map()));
  let presented = byBudget.get(budgetBytes);
  if (presented === undefined)
    byBudget.set(
      budgetBytes,
      (presented = compactAdvertisedInputSchema(schema, budgetBytes)),
    );
  return presented;
};
