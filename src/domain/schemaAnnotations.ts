import { z } from "zod";

export interface SchemaAnnotations {
  readonly rootDiscriminator?: string;
  readonly completeObservation?: true;
  readonly patternDeclaration?: "exact" | "wider";
  readonly objectRoot?: true;
}

const annotations = z.registry<SchemaAnnotations>();

export const schemaAnnotations = (
  schema: z.core.$ZodType,
): SchemaAnnotations | undefined => annotations.get(schema);

type ObjectAlternatives = readonly [z.core.$ZodObject, z.core.$ZodObject];

export const presentRootDiscriminator = <
  Schema extends z.ZodUnion<ObjectAlternatives>,
>(
  schema: Schema,
  discriminator: keyof z.input<Schema> & string,
): Schema => {
  annotations.add(schema, {
    ...annotations.get(schema),
    rootDiscriminator: discriminator,
  });
  return schema;
};

export const presentCompleteObservation = <Schema extends z.ZodType>(
  schema: Schema,
): Schema => {
  const annotated = schema.clone();
  annotations.add(annotated, { completeObservation: true });
  return annotated;
};

export const annotatePatternDeclaration = <Schema extends z.ZodType>(
  schema: Schema,
  relation: "exact" | "wider",
): Schema => {
  annotations.add(schema, {
    ...annotations.get(schema),
    patternDeclaration: relation,
  });
  return schema;
};

type ObjectUnion =
  | z.ZodUnion<readonly z.core.$ZodObject[]>
  | z.ZodDiscriminatedUnion<readonly z.core.$ZodObject[]>;

export const presentObjectRoot = <Schema extends ObjectUnion>(
  schema: Schema,
): Schema => {
  annotations.add(schema, { ...annotations.get(schema), objectRoot: true });
  return schema;
};
