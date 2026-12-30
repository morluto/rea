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
  "The compact input schema profile shows a reduced form. The server validates canonical input.";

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
  "Deeply nested fields omitted. The server validates full input.";

const EXAMPLE_GUIDANCE_MAX_BYTES = 1024;

const exampleGuidance = (
  schema: Record<string, unknown>,
): readonly string[] => {
  if (!Array.isArray(schema.examples)) return [];
  let smallest: string | undefined;
  let smallestBytes = Infinity;
  for (const example of schema.examples) {
    const text = JSON.stringify(example);
    if (text === undefined) continue;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > EXAMPLE_GUIDANCE_MAX_BYTES || bytes >= smallestBytes) continue;
    smallest = text;
    smallestBytes = bytes;
  }
  return smallest === undefined ? [] : [`Example arguments: ${smallest}`];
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

const fitsInput = (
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
  if (inline !== undefined && fitsInput(inline.schema, budgetBytes))
    return {
      ...inline,
      guidance: [...inline.guidance, ...defaults],
      presentation: "inline",
    };
  if (inline !== undefined) {
    const pruned = pruneSchemaBeyondDepth(inline.schema);
    if (pruned !== undefined && fitsInput(pruned, budgetBytes))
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
  const reductionSource = rootUnionSchemaForReduction(
    schema,
    references,
    budgetBytes,
  );
  for (const [keepScalarRules, keepDescription] of [
    [true, () => true],
    [true, isAuthoredDescription],
    [false, () => true],
    [true, () => false],
    [false, () => false],
  ] as const) {
    const reduced = projectToAdvertisedDialect(
      reduceToShallowProperties(
        reductionSource,
        INPUT_REDUCED_ANNOTATION,
        references,
        { keepScalarRules, keepDescription },
      ),
      "portable",
    );
    if (fitsInput(reduced.schema, budgetBytes))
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
