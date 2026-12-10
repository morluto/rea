import { z } from "zod";

import { declaredCheckedPattern } from "../domain/schemaConstraints.js";
import { decimalTokenPattern } from "./decimalTokenPattern.js";

/** Decimal integer argv text. Leading zeros stay decimal; `0x` and exponent spellings do not. */
const DECIMAL_INTEGER_TOKEN = /^[0-9]+$/u;
const DECIMAL_INTEGER_MESSAGE = "Expected a decimal integer";
const DECIMAL_NUMBER_MESSAGE = "Expected a decimal number";
const DECIMAL_NUMBER_TOKEN = /^[0-9]+(?:\.[0-9]+)?$/u;
const UNIT_INTERVAL_TOKEN = /^(?:0+(?:\.[0-9]+)?|0*1(?:\.0+)?)$/u;
const UPPER_HALF_UNIT_INTERVAL_TOKEN = /^(?:0+\.[5-9][0-9]*|0*1(?:\.0+)?)$/u;

const fractionalTokenPattern = (domain: z.ZodNumber): RegExp => {
  if (domain.maxValue === 1) {
    if (domain.minValue === 0) return UNIT_INTERVAL_TOKEN;
    if (domain.minValue === 0.5) return UPPER_HALF_UNIT_INTERVAL_TOKEN;
  }
  const minimum = domain.minValue;
  if (
    domain.maxValue === Infinity &&
    minimum !== null &&
    minimum > 0 &&
    Number.isSafeInteger(minimum)
  ) {
    // A whole-number floor bounds the integer part, not the decimal suffix.
    // Keep exclusive bounds and other refinements in the domain parser.
    const integerPart = decimalTokenPattern(z.number().min(minimum));
    return new RegExp(`^${integerPart.slice(1, -1)}(?:\\.[0-9]+)?$`, "u");
  }
  return DECIMAL_NUMBER_TOKEN;
};

type DecimalWrapper =
  | { readonly kind: "default"; readonly value: number | null }
  | { readonly kind: "prefault"; readonly value: number | null }
  | {
      readonly kind: "optional" | "exactOptional" | "nullable" | "readonly";
    };

/** A number field, or a set of non-negative integer literals such as Rizin's widths. */
type NumericCore = z.ZodNumber | z.ZodLiteral<number>;

export const isNumericCore = (field: z.ZodType): field is NumericCore =>
  field instanceof z.ZodNumber ||
  (field instanceof z.ZodLiteral &&
    [...field.values].every(
      (value) =>
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    ));

/** The decimal tokens of a literal set, so `--schema` admits only its members. */
const literalTokenGrammar = (
  domain: z.ZodLiteral<number>,
): { readonly pattern: RegExp; readonly message: string } => {
  const members = [...domain.values];
  return {
    pattern: new RegExp(`^0*(?:${members.join("|")})$`, "u"),
    message: `Expected one of ${members.join(", ")}`,
  };
};

const tokenGrammar = (domain: NumericCore) => {
  if (domain instanceof z.ZodNumber) {
    if (!domain.isInt)
      return z
        .string()
        .regex(fractionalTokenPattern(domain), DECIMAL_NUMBER_MESSAGE);
    return declaredCheckedPattern(
      z.string().regex(DECIMAL_INTEGER_TOKEN, DECIMAL_INTEGER_MESSAGE),
      new RegExp(decimalTokenPattern(domain), "u"),
    );
  }
  const { pattern, message } = literalTokenGrammar(domain);
  return z.string().regex(pattern, message);
};

const decimalToken = (domain: NumericCore) =>
  tokenGrammar(domain).pipe(z.coerce.number<string>()).pipe(domain);

const unwrapSchema = (field: { unwrap: () => unknown }): z.ZodType =>
  field.unwrap() as z.ZodType;

/**
 * Command schemas advertise Zod's output view. Publish the input view so an argv token
 * grammar that transforms text survives `--schema` and other SDK conversions.
 */
export const publishArgvInput = <Field extends z.ZodType>(
  field: Field,
): Field => {
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(field, {
    io: "input",
  });
  return field.meta(inputSchema);
};

const numericStack = (
  field: z.ZodType,
):
  | {
      readonly core: NumericCore;
      readonly wrappers: readonly DecimalWrapper[];
      readonly description: string | undefined;
    }
  | undefined => {
  const wrappers: DecimalWrapper[] = [];
  let description: string | undefined;
  let current = field;
  for (;;) {
    if (description === undefined && current.description !== undefined)
      description = current.description;
    if (current instanceof z.ZodDefault || current instanceof z.ZodPrefault)
      wrappers.push({
        kind: current instanceof z.ZodDefault ? "default" : "prefault",
        value: current.parse(undefined) as number | null,
      });
    else if (current instanceof z.ZodOptional)
      wrappers.push({ kind: "optional" });
    else if (current instanceof z.ZodExactOptional)
      wrappers.push({ kind: "exactOptional" });
    else if (current instanceof z.ZodNullable)
      wrappers.push({ kind: "nullable" });
    else if (current instanceof z.ZodReadonly)
      wrappers.push({ kind: "readonly" });
    else break;
    current = unwrapSchema(current);
  }
  return isNumericCore(current)
    ? { core: current, wrappers, description }
    : undefined;
};

const applyDecimalWrappers = (
  field: z.ZodType,
  wrappers: readonly DecimalWrapper[],
): z.ZodType => {
  let admitted = field;
  for (const wrapper of wrappers.toReversed()) {
    if (wrapper.kind === "nullable") admitted = admitted.nullable();
    else if (wrapper.kind === "optional") admitted = admitted.optional();
    else if (wrapper.kind === "exactOptional")
      admitted = admitted.exactOptional();
    else if (wrapper.kind === "readonly") admitted = admitted.readonly();
    else if (wrapper.kind === "prefault")
      admitted = admitted.prefault(wrapper.value as never);
    else if (wrapper.kind === "default")
      admitted = admitted.default(wrapper.value as never);
  }
  return admitted;
};

/**
 * Parse a decimal token, then let the domain field own bounds, defaults,
 * nullability and help. JSON numbers remain valid for schema consumers.
 */
export const cliDecimalField = <Field extends z.ZodType>(
  field: Field,
): z.ZodType<z.output<Field>> => {
  const numeric = numericStack(field);
  if (numeric === undefined)
    throw new Error(
      `cliDecimalField expected a numeric domain field, received ${field.constructor.name}`,
    );
  const branches = [numeric.core, decimalToken(numeric.core)] as const;
  // The union fails as a whole only when neither a number nor a decimal token
  // was given; a decimal outside a number domain reports the domain's own
  // issue. Both branches reject a non-member of a literal set, and incur
  // reports only the union issue, so the union names the members.
  const admitted = applyDecimalWrappers(
    z.union(branches, {
      error:
        numeric.core instanceof z.ZodLiteral
          ? literalTokenGrammar(numeric.core).message
          : numeric.core.isInt
            ? DECIMAL_INTEGER_MESSAGE
            : DECIMAL_NUMBER_MESSAGE,
    }),
    numeric.wrappers,
  );
  const described =
    numeric.description === undefined
      ? admitted
      : admitted.describe(numeric.description);
  return publishArgvInput(described) as z.ZodType<z.output<Field>>;
};

/** Adapt each numeric property of a shared shape; other properties stay unchanged. */
export const cliDecimalShape = <Shape extends Record<string, z.ZodType>>(
  shape: Shape,
): Shape =>
  Object.fromEntries(
    Object.entries(shape).map(([key, field]) => [
      key,
      numericStack(field) === undefined ? field : cliDecimalField(field),
    ]),
  ) as Shape;
