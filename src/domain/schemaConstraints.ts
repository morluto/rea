import { z } from "zod";

import { annotatePatternDeclaration } from "./schemaAnnotations.js";

type Primitive = string | number | boolean;

export const distinctItems = <Schema extends z.ZodArray<z.ZodType<Primitive>>>(
  schema: Schema,
  message: string,
): Schema =>
  schema
    .refine((items) => new Set(items).size === items.length, { message })
    .meta({ uniqueItems: true });

export const excludedValues = <Schema extends z.ZodType<Primitive>>(
  schema: Schema,
  values: readonly Primitive[],
  message: string,
): Schema =>
  schema
    .refine((value) => !values.includes(value), { message })
    .meta({ not: { enum: [...values] } });

export const maxCodePoints = (
  schema: z.ZodString,
  maximum: number,
  message: string,
): z.ZodString =>
  schema
    .refine(
      (value) => {
        const characters = value[Symbol.iterator]();
        for (let count = 0; count <= maximum; count += 1)
          if (characters.next().done) return true;
        return false;
      },
      { message, abort: true },
    )
    .meta({ maxLength: maximum });

export interface PresenceRule<Field extends string> {
  readonly when: Field;
  readonly equals?: Primitive;
  readonly requires: Field;
  readonly requiresValue?: Primitive | readonly [Primitive, ...Primitive[]];
  readonly message: string;
  readonly path?: Field;
}

type Declaration = Record<string, unknown>;

const meetsRequirement = (
  actual: unknown,
  expected: PresenceRule<string>["requiresValue"],
): boolean => {
  if (expected === undefined) return actual !== undefined;
  if (typeof expected === "object") return expected.some((v) => v === actual);
  return actual === expected;
};

const declarePresence = (
  rules: readonly PresenceRule<string>[],
): Declaration => {
  const dependentRequired: Record<string, string[]> = {};
  const conditionals: Declaration[] = [];
  for (const rule of rules) {
    if (rule.equals === undefined && rule.requiresValue === undefined) {
      (dependentRequired[rule.when] ??= []).push(rule.requires);
      continue;
    }
    const expected = rule.requiresValue;
    conditionals.push({
      if: {
        ...(rule.equals === undefined
          ? {}
          : { properties: { [rule.when]: { const: rule.equals } } }),
        required: [rule.when],
      },
      then: {
        required: [rule.requires],
        ...(expected === undefined
          ? {}
          : {
              properties: {
                [rule.requires]:
                  typeof expected === "object"
                    ? { enum: [...expected] }
                    : { const: expected },
              },
            }),
      },
    });
  }
  return {
    ...(Object.keys(dependentRequired).length === 0
      ? {}
      : { dependentRequired }),
    ...(conditionals.length === 1
      ? conditionals[0]
      : conditionals.length > 1
        ? { allOf: conditionals }
        : {}),
  };
};

export const requirePresence = <
  Schema extends z.ZodObject,
  Field extends keyof z.output<Schema> & string,
>(
  schema: Schema,
  rules: readonly PresenceRule<Field>[],
): Schema =>
  schema
    .superRefine((parsed, context) => {
      const value = parsed as Record<string, unknown>;
      for (const rule of rules) {
        const trigger = value[rule.when];
        if (
          trigger === undefined ||
          (rule.equals !== undefined && trigger !== rule.equals) ||
          meetsRequirement(value[rule.requires], rule.requiresValue)
        )
          continue;
        context.addIssue({
          code: "custom",
          path: [rule.path ?? rule.when],
          message: rule.message,
        });
      }
    })
    .meta(declarePresence(rules));

export interface PatternDeclaration {
  readonly matches?: readonly RegExp[];
  readonly excludes?: readonly RegExp[];
  readonly relation: "exact" | "wider";
}

const declaredPattern = (expression: RegExp): string => {
  if (expression.flags !== "" && expression.flags !== "u")
    throw new TypeError(
      `Pattern /${expression.source}/${expression.flags} has flags JSON Schema cannot declare`,
    );
  return expression.source;
};

export const declaredCheckedPattern = <Schema extends z.ZodString>(
  schema: Schema,
  pattern: RegExp,
): Schema => schema.meta({ pattern: declaredPattern(pattern) });

export const declaredByPatterns = <Schema extends z.ZodString>(
  schema: Schema,
  predicate: ((value: string) => boolean) | RegExp,
  declaration: PatternDeclaration,
  check: { readonly message: string; readonly abort?: boolean },
): Schema => {
  const allOf = [
    ...(declaration.matches ?? []).map((expression) => ({
      pattern: declaredPattern(expression),
    })),
    ...(declaration.excludes ?? []).map((expression) => ({
      not: { pattern: declaredPattern(expression) },
    })),
  ];
  if (allOf.length === 0)
    throw new TypeError("A pattern declaration needs at least one pattern");
  return annotatePatternDeclaration(
    (predicate instanceof RegExp
      ? schema.regex(predicate, check)
      : schema.refine(predicate, check)
    ).meta({ allOf }) as Schema,
    declaration.relation,
  );
};

export const jsonDocumentText = <Schema extends z.ZodString>(
  schema: Schema,
  contentSchema?: Record<string, unknown>,
): Schema =>
  schema.meta({
    contentMediaType: "application/json",
    ...(contentSchema === undefined ? {} : { contentSchema }),
  });
