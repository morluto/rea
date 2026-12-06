import { z } from "zod";

import {
  MAX_NODE_TIMER_DELAY_MS,
  MAXIMUM_SINGLE_STRING_OUTPUT_BYTES,
} from "../analysisResourceLimits.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import type { AnalysisParameterLimit } from "../analysisSettings.js";

/** Public operation name shared by the CLI, MCP and the provider. */
export const INSPECT_FLOSS_STRINGS_OPERATION = "inspect_floss_strings";

/**
 * Bounds of the controls an analyst plausibly raises within a session. Each
 * one is also a registered analysis setting with a launch seed; an explicit
 * argument wins over both.
 */
export const FLOSS_SETTING_BOUNDS = {
  command_timeout_ms: {
    minimum: 1,
    // Node's timer delay ceiling (signed 32-bit milliseconds).
    maximum: MAX_NODE_TIMER_DELAY_MS,
    // FLOSS emulates candidate decoding functions; large samples take minutes.
    default_value: 600_000,
  },
  max_output_bytes: {
    minimum: 4096,
    // FLOSS's stdout is decoded as one string for JSON.parse, so the
    // allowance stays within Node's single-string ceiling.
    maximum: MAXIMUM_SINGLE_STRING_OUTPUT_BYTES,
    // FLOSS prints one JSON document; it is parsed once the command exits.
    default_value: 64 * 1024 * 1024,
  },
  max_strings: {
    minimum: 1,
    maximum: 1_000_000,
    default_value: 2000,
  },
} as const;

/** Per-call identity-pass budget for the analyzed file. */
export const FLOSS_FILE_BYTES = {
  minimum: 1,
  // FLOSS loads and emulates the whole file, so the default stays modest.
  maximum: 16 * 1024 * 1024 * 1024,
  default_value: 512 * 1024 * 1024,
} as const;

/** The per-call `max_file_bytes` limit that refused the selected file. */
export const flossFileBytesLimit = (
  effectiveValue: number,
  requiredValue?: number,
): AnalysisParameterLimit => ({
  control_kind: "parameter",
  parameter: "max_file_bytes",
  effective_value: effectiveValue,
  unit: "bytes",
  ...FLOSS_FILE_BYTES,
  applies_at: "next_call",
  ...(requiredValue === undefined ? {} : { required_value: requiredValue }),
});

/** Input formats FLOSS accepts with `-f`; omitted, FLOSS detects the format. */
export const FLOSS_INPUT_FORMATS = ["pe", "sc32", "sc64"] as const;

/** The string classes FLOSS can recover, as `--only` names them. */
export const FLOSS_STRING_TYPES = [
  "static",
  "stack",
  "tight",
  "decoded",
] as const;
export type FlossStringType = (typeof FLOSS_STRING_TYPES)[number];

/** Classes recovered by default: the ones static string listings miss. */
export const FLOSS_DEFAULT_STRING_TYPES: readonly FlossStringType[] = [
  "stack",
  "tight",
  "decoded",
];

/** FLOSS's default and accepted minimum string length. */
export const FLOSS_MIN_LENGTH = {
  minimum: 1,
  maximum: 4096,
  default_value: 4,
} as const;

const settingParameter = (
  name: keyof typeof FLOSS_SETTING_BOUNDS,
  description: string,
) =>
  z
    .number()
    .int()
    .min(FLOSS_SETTING_BOUNDS[name].minimum)
    .max(FLOSS_SETTING_BOUNDS[name].maximum)
    .exactOptional()
    .describe(
      `${description} (default ${String(FLOSS_SETTING_BOUNDS[name].default_value)}, range ${String(FLOSS_SETTING_BOUNDS[name].minimum)}..${String(FLOSS_SETTING_BOUNDS[name].maximum)}). Overrides floss.${name} for this call.`,
    );

/** One FLOSS run against a caller-selected local file. */
export const inspectFlossStringsInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path to the local file to analyze; it is read and emulated by FLOSS, never executed natively",
  ),
  string_types: z
    .array(z.enum(FLOSS_STRING_TYPES))
    .min(1)
    .max(FLOSS_STRING_TYPES.length)
    .refine((types) => new Set(types).size === types.length, {
      message: "string_types must not repeat a type",
    })
    .exactOptional()
    .describe(
      "String classes to recover, passed as FLOSS --only (default stack, tight, decoded). static lists strings stored as bytes in the file",
    ),
  min_length: z
    .number()
    .int()
    .min(FLOSS_MIN_LENGTH.minimum)
    .max(FLOSS_MIN_LENGTH.maximum)
    .exactOptional()
    .describe(
      `Minimum string length, passed as FLOSS -n (default ${String(FLOSS_MIN_LENGTH.default_value)})`,
    ),
  format: z
    .enum(FLOSS_INPUT_FORMATS)
    .exactOptional()
    .describe(
      "Input format passed as FLOSS -f; omitted, FLOSS detects it. sc32 and sc64 select raw 32- or 64-bit shellcode",
    ),
  max_strings: settingParameter(
    "max_strings",
    "Strings listed inline across all classes; later strings are counted but not listed",
  ),
  max_output_bytes: settingParameter(
    "max_output_bytes",
    "Bytes of FLOSS stdout parsed, and of stderr retained; exceeding it stops the run",
  ),
  command_timeout_ms: settingParameter(
    "command_timeout_ms",
    "Deadline in milliseconds for the FLOSS command",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(FLOSS_FILE_BYTES.minimum)
    .max(FLOSS_FILE_BYTES.maximum)
    .exactOptional()
    .describe(
      `Largest analyzed file admitted (default ${String(FLOSS_FILE_BYTES.default_value)} bytes)`,
    ),
});
export type InspectFlossStringsInput = z.output<
  typeof inspectFlossStringsInputSchema
>;

/** The selected classes in FLOSS's canonical order. */
export const flossRequestedTypes = (
  input: InspectFlossStringsInput,
): FlossStringType[] => {
  const selected = input.string_types ?? FLOSS_DEFAULT_STRING_TYPES;
  return FLOSS_STRING_TYPES.filter((type) => selected.includes(type));
};

const nonnegativeSafeInteger = z.int().nonnegative();

/** One recovered string with where FLOSS found or produced it. */
export const flossStringSchema = z.strictObject({
  type: z.enum(FLOSS_STRING_TYPES),
  string: z.string(),
  encoding: z.string().nullable(),
  offset: nonnegativeSafeInteger
    .nullable()
    .describe(
      "File offset of a static string, or the stack frame offset FLOSS reports for a stack or tight string",
    ),
  function: nonnegativeSafeInteger
    .nullable()
    .describe("Virtual address of the function that built the string"),
  program_counter: nonnegativeSafeInteger.nullable(),
  address: nonnegativeSafeInteger
    .nullable()
    .describe("Where a decoded string was written, as FLOSS reports it"),
  address_type: z.string().nullable(),
  decoded_at: nonnegativeSafeInteger
    .nullable()
    .describe("Call site of the decoding routine for a decoded string"),
  decoding_routine: nonnegativeSafeInteger
    .nullable()
    .describe("Virtual address of the routine that decoded the string"),
});
export type FlossString = z.infer<typeof flossStringSchema>;

/** What FLOSS did for one requested string class. */
export const flossStringClassSchema = z.strictObject({
  type: z.enum(FLOSS_STRING_TYPES),
  examined: z
    .boolean()
    .describe(
      "false when FLOSS did not run this class, so its count is not evidence of absence",
    ),
  count: nonnegativeSafeInteger,
  listed: nonnegativeSafeInteger,
  runtime_seconds: z.number().nonnegative().nullable(),
});
export type FlossStringClass = z.infer<typeof flossStringClassSchema>;

const settingSource = z.enum(["default", "setting", "runtime", "request"]);
const effectiveLimit = z.strictObject({
  value: nonnegativeSafeInteger,
  source: settingSource,
});

/** FLOSS's description of its own run, from the result document's metadata. */
export const flossRunSchema = z.strictObject({
  version: z.string().min(1),
  imagebase: nonnegativeSafeInteger.nullable(),
  min_length: nonnegativeSafeInteger.nullable(),
  language: z.string().nullable(),
  runtime_seconds: z.number().nonnegative().nullable(),
});
export type FlossRun = z.infer<typeof flossRunSchema>;

/** Recovered strings for one analyzed file, bound to its digest. */
export const flossStringsSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string().min(1),
    sha256: digestSchema,
    bytes: nonnegativeSafeInteger,
  }),
  string_types: z.array(z.enum(FLOSS_STRING_TYPES)).min(1),
  min_length: nonnegativeSafeInteger,
  format: z.enum(FLOSS_INPUT_FORMATS).nullable(),
  floss: flossRunSchema,
  classes: z.array(flossStringClassSchema),
  strings: z.array(flossStringSchema),
  coverage: z.strictObject({
    status: knownCoverageStatusSchema.describe(
      "partial when strings beyond max_strings are unlisted or a requested class was not examined",
    ),
    strings: nonnegativeSafeInteger,
    listed_strings: nonnegativeSafeInteger,
  }),
  limits: z.strictObject({
    max_strings: effectiveLimit,
    max_output_bytes: effectiveLimit,
    command_timeout_ms: effectiveLimit,
    max_file_bytes: nonnegativeSafeInteger,
  }),
  limitations: z.array(z.string().min(1)).min(1),
});
export type FlossStrings = z.infer<typeof flossStringsSchema>;
export type FlossSettingSource = z.infer<typeof settingSource>;

/** One accepted control value and where it came from. */
export interface FlossSettingValue {
  readonly value: number;
  readonly source: FlossSettingSource;
}

/** The resolved controls of one run, in the shape the result reports them. */
export interface FlossScanSettings {
  readonly max_strings: FlossSettingValue;
  readonly max_output_bytes: FlossSettingValue;
  readonly command_timeout_ms: FlossSettingValue;
}
