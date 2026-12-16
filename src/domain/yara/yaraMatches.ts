import { z } from "zod";

import { MAX_NODE_TIMER_DELAY_MS } from "../analysisResourceLimits.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { artifactReportSourceSchema } from "../artifactReportSource.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import type { AnalysisParameterLimit } from "../analysisSettings.js";

export const INSPECT_YARA_MATCHES_OPERATION = "inspect_yara_matches";

/**
 * The YARA implementations REA can run: `yara` is YARA 4.x and `yara-x` is
 * YARA-X's `yr` command. Their command lines and output grammars differ.
 */
export const YARA_IMPLEMENTATIONS = ["yara", "yara-x"] as const;
export type YaraImplementation = (typeof YARA_IMPLEMENTATIONS)[number];

export const YARA_SETTING_BOUNDS = {
  command_timeout_ms: {
    minimum: 1,
    maximum: MAX_NODE_TIMER_DELAY_MS,
    default_value: 60_000,
  },
  max_output_bytes: {
    minimum: 4096,
    maximum: 1024 * 1024 * 1024,
    default_value: 64 * 1024 * 1024,
  },
  max_matches: {
    minimum: 1,
    maximum: 100_000,
    default_value: 256,
  },
} as const;

export const YARA_FILE_BYTES = {
  minimum: 1,
  maximum: 64 * 1024 * 1024 * 1024,
  default_value: 2 * 1024 * 1024 * 1024,
} as const;

export const MAX_YARA_RULE_FILES = 64;

export const yaraFileBytesLimit = (
  effectiveValue: number,
  requiredValue?: number,
): AnalysisParameterLimit => ({
  control_kind: "parameter",
  parameter: "max_file_bytes",
  effective_value: effectiveValue,
  unit: "bytes",
  ...YARA_FILE_BYTES,
  applies_at: "next_call",
  ...(requiredValue === undefined ? {} : { required_value: requiredValue }),
});

const settingParameter = (
  name: keyof typeof YARA_SETTING_BOUNDS,
  description: string,
) =>
  z
    .number()
    .int()
    .min(YARA_SETTING_BOUNDS[name].minimum)
    .max(YARA_SETTING_BOUNDS[name].maximum)
    .exactOptional()
    .describe(
      `${description} (default ${String(YARA_SETTING_BOUNDS[name].default_value)}, range ${String(YARA_SETTING_BOUNDS[name].minimum)}..${String(YARA_SETTING_BOUNDS[name].maximum)}). Overrides yara.${name} for this call.`,
    );

export const inspectYaraMatchesInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path to the local file to scan; it is read, never executed",
  ),
  rule_paths: z
    .array(absoluteLocalPathStringSchema)
    .min(1)
    .max(MAX_YARA_RULE_FILES)
    .describe(
      `Absolute paths to YARA rule source files, compiled together in this order (at most ${String(MAX_YARA_RULE_FILES)})`,
    ),
  fast_scan: z
    .boolean()
    .exactOptional()
    .describe(
      "Pass yara --fast-scan: stop at the first match of each string, so string match counts are lower bounds",
    ),
  max_matches: settingParameter(
    "max_matches",
    "String matches retained inline across all rules; later matches are counted but not listed",
  ),
  max_output_bytes: settingParameter(
    "max_output_bytes",
    "Bytes of yara stdout parsed, and of stderr retained; exceeding it stops the scan",
  ),
  command_timeout_ms: settingParameter(
    "command_timeout_ms",
    "Deadline in milliseconds for the yara command",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(YARA_FILE_BYTES.minimum)
    .max(YARA_FILE_BYTES.maximum)
    .exactOptional()
    .describe(
      `Largest scanned file or rule file admitted (default ${String(YARA_FILE_BYTES.default_value)} bytes)`,
    ),
});
export type InspectYaraMatchesInput = z.output<
  typeof inspectYaraMatchesInputSchema
>;

const nonnegativeSafeInteger = z.int().nonnegative();
const fileIdentity = artifactReportSourceSchema(nonnegativeSafeInteger);

export const yaraMetaSchema = z.discriminatedUnion("type", [
  z.strictObject({
    identifier: z.string().min(1),
    type: z.literal("string"),
    value: z.string(),
  }),
  z.strictObject({
    identifier: z.string().min(1),
    type: z
      .literal("bytes")
      .describe("A string value that is not valid UTF-8, as lowercase hex"),
    value: z.string().regex(/^(?:[0-9a-f]{2})*$/u),
  }),
  z.strictObject({
    identifier: z.string().min(1),
    type: z.literal("integer"),
    value: z
      .union([z.int(), z.string().regex(/^-?\d+$/u)])
      .describe("A number, or decimal text beyond the safe integer range"),
  }),
  z.strictObject({
    identifier: z.string().min(1),
    type: z.literal("boolean"),
    value: z.boolean(),
  }),
  z.strictObject({
    identifier: z.string().min(1),
    type: z.literal("float").describe("A floating-point value; only YARA-X"),
    value: z.number(),
  }),
]);
export type YaraMeta = z.infer<typeof yaraMetaSchema>;

export const yaraStringMatchSchema = z.strictObject({
  identifier: z.string().regex(/^\$[A-Za-z0-9_]*$/u),
  file_offset: nonnegativeSafeInteger,
  length: nonnegativeSafeInteger.describe(
    "Matched length in bytes. yara reports at most 512 for a longer match; yara-x reports the full length",
  ),
  data: z
    .string()
    .describe(
      "Matched bytes as the implementation displays them, at most the first 512. yara: printable ASCII, \\xNN escapes for other bytes of text and regex strings, spaced hex for hex strings. yara-x: printable ASCII with backslash escapes for every pattern kind, followed by ' ... N more bytes' when shortened",
    ),
});
export type YaraStringMatch = z.infer<typeof yaraStringMatchSchema>;

export const yaraRuleMatchSchema = z.strictObject({
  rule: z.string().min(1),
  tags: z.array(z.string().min(1)),
  meta: z.array(yaraMetaSchema),
  string_match_count: nonnegativeSafeInteger.describe(
    "Every string match yara reported for this rule, including unlisted ones",
  ),
  strings: z.array(yaraStringMatchSchema),
});
export type YaraRuleMatch = z.infer<typeof yaraRuleMatchSchema>;

const settingSource = z.enum(["default", "setting", "runtime", "request"]);
const effectiveLimit = z.strictObject({
  value: nonnegativeSafeInteger,
  source: settingSource,
});

export const yaraMatchesSchema = z.strictObject({
  artifact: fileIdentity,
  rule_files: z.array(fileIdentity).min(1),
  implementation: z
    .enum(YARA_IMPLEMENTATIONS)
    .describe(
      "The implementation REA ran: yara (YARA 4.x) or yara-x (the YARA-X yr command)",
    ),
  fast_scan: z.boolean(),
  matches: z.array(yaraRuleMatchSchema),
  coverage: z.strictObject({
    status: knownCoverageStatusSchema.describe(
      "partial when string matches beyond max_matches are unlisted",
    ),
    matched_rules: nonnegativeSafeInteger,
    string_matches: nonnegativeSafeInteger,
    listed_string_matches: nonnegativeSafeInteger,
  }),
  limits: z.strictObject({
    max_matches: effectiveLimit,
    max_output_bytes: effectiveLimit,
    command_timeout_ms: effectiveLimit,
    max_file_bytes: nonnegativeSafeInteger,
  }),
  warnings: z
    .array(z.string().min(1))
    .describe("Compiler and scan warnings yara printed, verbatim"),
  limitations: z.array(z.string().min(1)).min(1),
});
export type YaraMatches = z.infer<typeof yaraMatchesSchema>;
export type YaraSettingSource = z.infer<typeof settingSource>;

export interface YaraSettingValue {
  readonly value: number;
  readonly source: YaraSettingSource;
}

export interface YaraScanSettings {
  readonly max_matches: YaraSettingValue;
  readonly max_output_bytes: YaraSettingValue;
  readonly command_timeout_ms: YaraSettingValue;
}
