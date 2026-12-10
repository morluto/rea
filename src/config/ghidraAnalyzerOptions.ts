import { z } from "zod";

export const MAX_GHIDRA_ANALYZER_OPTIONS = 32;
export const MAX_GHIDRA_ANALYZER_OPTION_NAME_LENGTH = 120;
export const MAX_GHIDRA_ANALYZER_OPTION_STRING_LENGTH = 1024;

// Names are passed to Ghidra exactly, inside a JSON file, so only characters
// that cannot appear in a registered Ghidra option name are refused.
const ghidraOptionNameSchema = z
  .string()
  .min(1)
  .max(MAX_GHIDRA_ANALYZER_OPTION_NAME_LENGTH)
  .refine(
    (name) => name.trim() === name && !/\p{Cc}/u.test(name),
    "must be an exact Ghidra name without leading or trailing whitespace or control characters",
  );

/**
 * A JSON value for one analyzer option. Ghidra checks it against the option's
 * registered type; a JSON integer beyond 2^53 - 1 would lose precision before
 * reaching Ghidra, so 64-bit integers that large are written as decimal strings.
 */
export const ghidraAnalyzerOptionValueSchema = z.union([
  z.boolean(),
  z
    .number()
    .refine(
      (value) => !Number.isInteger(value) || Number.isSafeInteger(value),
      "must write an integer beyond ±(2^53 - 1) as a decimal string",
    ),
  z
    .string()
    .max(MAX_GHIDRA_ANALYZER_OPTION_STRING_LENGTH)
    .refine((value) => !value.includes("\0"), "must not contain NUL"),
]);
export type GhidraAnalyzerOptionValue = z.infer<
  typeof ghidraAnalyzerOptionValueSchema
>;

/** One analyzer option override, in the order REA commits and applies them. */
export interface GhidraAnalyzerOption {
  readonly analyzer: string;
  readonly option: string;
  readonly value: GhidraAnalyzerOptionValue;
}

const ghidraAnalyzerOptionsObjectSchema = z.record(
  ghidraOptionNameSchema,
  z.record(ghidraOptionNameSchema, ghidraAnalyzerOptionValueSchema),
);

/** Sorted by analyzer, then option, so equal settings commit equal profiles. */
const compareNames = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * Parse `REA_GHIDRA_ANALYZER_OPTIONS`, a JSON object keyed by exact Ghidra
 * analyzer name and then exact option name, for example
 * `{"Non-Returning Functions - Discovered":{"Repair Flow Damage":false}}`.
 * An object without options selects no override.
 */
export const ghidraAnalyzerOptionsSchema = z
  .string()
  .transform((value, context): unknown => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      context.addIssue({
        code: "custom",
        message:
          'must be a JSON object such as {"Analyzer Name":{"Option Name":false}}',
      });
      return z.NEVER;
    }
  })
  .pipe(ghidraAnalyzerOptionsObjectSchema)
  .transform((analyzers): readonly GhidraAnalyzerOption[] =>
    Object.entries(analyzers)
      .flatMap(([analyzer, options]) =>
        Object.entries(options).map(([option, value]) => ({
          analyzer,
          option,
          value,
        })),
      )
      .sort(
        (left, right) =>
          compareNames(left.analyzer, right.analyzer) ||
          compareNames(left.option, right.option),
      ),
  )
  .refine(
    (options) => options.length <= MAX_GHIDRA_ANALYZER_OPTIONS,
    `must set at most ${MAX_GHIDRA_ANALYZER_OPTIONS} analyzer options`,
  )
  .transform((options) => (options.length === 0 ? undefined : options));
