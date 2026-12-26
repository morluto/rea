import { z } from "zod";

import {
  MAX_NODE_TIMER_DELAY_MS,
  MAXIMUM_SINGLE_STRING_OUTPUT_BYTES,
} from "../analysisResourceLimits.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { digestSchema } from "../digests.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import type { AnalysisParameterLimit } from "../analysisSettings.js";

export const INSPECT_CAPA_MATCHES_OPERATION = "inspect_capa_matches";

export const CAPA_SETTING_BOUNDS = {
  command_timeout_ms: {
    minimum: 1,
    maximum: MAX_NODE_TIMER_DELAY_MS,
    default_value: 600_000,
  },
  max_output_bytes: {
    minimum: 4096,
    maximum: MAXIMUM_SINGLE_STRING_OUTPUT_BYTES,
    default_value: 64 * 1024 * 1024,
  },
  max_matches_per_rule: {
    minimum: 1,
    maximum: 100_000,
    default_value: 16,
  },
} as const;

export const CAPA_FILE_BYTES = {
  minimum: 1,
  maximum: 16 * 1024 * 1024 * 1024,
  default_value: 512 * 1024 * 1024,
} as const;

export const capaFileBytesLimit = (
  effectiveValue: number,
  requiredValue?: number,
): AnalysisParameterLimit => ({
  control_kind: "parameter",
  parameter: "max_file_bytes",
  effective_value: effectiveValue,
  unit: "bytes",
  ...CAPA_FILE_BYTES,
  applies_at: "next_call",
  ...(requiredValue === undefined ? {} : { required_value: requiredValue }),
});

export const CAPA_RULE_FILES = {
  minimum: 1,
  maximum: 1_000_000,
  default_value: 20_000,
} as const;

export const capaRuleWalkEntries = (maxRuleFiles: number): number =>
  maxRuleFiles * 4 + 1024;

export const capaRuleFilesLimit = (
  effectiveValue: number,
): AnalysisParameterLimit => ({
  control_kind: "parameter",
  parameter: "max_rule_files",
  effective_value: effectiveValue,
  unit: "count",
  ...CAPA_RULE_FILES,
  applies_at: "next_call",
});

export const CAPA_RULE_BYTES = {
  minimum: 1,
  maximum: 4 * 1024 * 1024 * 1024,
  default_value: 64 * 1024 * 1024,
} as const;

export const capaRuleBytesLimit = (
  effectiveValue: number,
  requiredValue?: number,
): AnalysisParameterLimit => ({
  control_kind: "parameter",
  parameter: "max_rule_bytes",
  effective_value: effectiveValue,
  unit: "bytes",
  ...CAPA_RULE_BYTES,
  applies_at: "next_call",
  ...(requiredValue === undefined ? {} : { required_value: requiredValue }),
});

export const CAPA_INPUT_FORMATS = [
  "pe",
  "elf",
  "dotnet",
  "sc32",
  "sc64",
] as const;

const settingParameter = (
  name: keyof typeof CAPA_SETTING_BOUNDS,
  description: string,
) =>
  z
    .number()
    .int()
    .min(CAPA_SETTING_BOUNDS[name].minimum)
    .max(CAPA_SETTING_BOUNDS[name].maximum)
    .exactOptional()
    .describe(
      `${description} (default ${String(CAPA_SETTING_BOUNDS[name].default_value)}, range ${String(CAPA_SETTING_BOUNDS[name].minimum)}..${String(CAPA_SETTING_BOUNDS[name].maximum)}). Overrides capa.${name} for this call.`,
    );

export const inspectCapaMatchesInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path to the local file to analyze; it is read, never executed",
  ),
  rules_path: absoluteLocalPathStringSchema
    .exactOptional()
    .describe(
      "Absolute path to a capa rule file or rules directory; its rules are copied into a hashed snapshot that capa reads with -r. Omitted, capa uses the rules it ships with",
    ),
  format: z
    .enum(CAPA_INPUT_FORMATS)
    .exactOptional()
    .describe(
      "Input format passed as capa -f; omitted, capa detects it. sc32 and sc64 select raw 32- or 64-bit shellcode",
    ),
  max_matches_per_rule: settingParameter(
    "max_matches_per_rule",
    "Match addresses listed inline per rule; later addresses are counted but not listed",
  ),
  max_output_bytes: settingParameter(
    "max_output_bytes",
    "Bytes of capa stdout parsed, and of stderr retained; exceeding it stops the run",
  ),
  command_timeout_ms: settingParameter(
    "command_timeout_ms",
    "Deadline in milliseconds for the capa command",
  ),
  max_file_bytes: z
    .number()
    .int()
    .min(CAPA_FILE_BYTES.minimum)
    .max(CAPA_FILE_BYTES.maximum)
    .exactOptional()
    .describe(
      `Largest analyzed file admitted; rule files use max_rule_bytes (default ${String(CAPA_FILE_BYTES.default_value)} bytes)`,
    ),
  max_rule_files: z
    .number()
    .int()
    .min(CAPA_RULE_FILES.minimum)
    .max(CAPA_RULE_FILES.maximum)
    .exactOptional()
    .describe(
      `Most rule files staged from one rules directory (default ${String(CAPA_RULE_FILES.default_value)}, range ${String(CAPA_RULE_FILES.minimum)}..${String(CAPA_RULE_FILES.maximum)}); applies only when rules_path is a directory`,
    ),
  max_rule_bytes: z
    .number()
    .int()
    .min(CAPA_RULE_BYTES.minimum)
    .max(CAPA_RULE_BYTES.maximum)
    .exactOptional()
    .describe(
      `Total bytes of rule files staged from rules_path, shared by all of them (default ${String(CAPA_RULE_BYTES.default_value)}, range ${String(CAPA_RULE_BYTES.minimum)}..${String(CAPA_RULE_BYTES.maximum)})`,
    ),
});
export type InspectCapaMatchesInput = z.output<
  typeof inspectCapaMatchesInputSchema
>;

const nonnegativeSafeInteger = z.int().nonnegative();

export const capaAddressSchema = z.strictObject({
  type: z.string().min(1),
  value: z.union([
    nonnegativeSafeInteger,
    z.array(nonnegativeSafeInteger),
    z.null(),
  ]),
});
export type CapaAddress = z.infer<typeof capaAddressSchema>;

export const capaAttackSchema = z.strictObject({
  id: z.string().min(1),
  tactic: z.string().nullable(),
  technique: z.string().nullable(),
  subtechnique: z.string().nullable(),
});

export const capaMbcSchema = z.strictObject({
  id: z.string().min(1),
  objective: z.string().nullable(),
  behavior: z.string().nullable(),
  method: z.string().nullable(),
});

export const capaRuleMatchSchema = z.strictObject({
  name: z.string().min(1),
  namespace: z.string().nullable(),
  scopes: z.strictObject({
    static: z.string().nullable(),
    dynamic: z.string().nullable(),
  }),
  attack: z.array(capaAttackSchema),
  mbc: z.array(capaMbcSchema),
  match_count: nonnegativeSafeInteger.describe(
    "Every location capa reported for this rule, including unlisted ones",
  ),
  match_addresses: z.array(capaAddressSchema),
});
export type CapaRuleMatch = z.infer<typeof capaRuleMatchSchema>;

const settingSource = z.enum(["default", "setting", "runtime", "request"]);
const effectiveLimit = z.strictObject({
  value: nonnegativeSafeInteger,
  source: settingSource,
});

export const capaRunSchema = z.strictObject({
  version: z.string().min(1),
  flavor: z.string().nullable(),
  format: z.string().nullable(),
  arch: z.string().nullable(),
  os: z.string().nullable(),
  base_address: capaAddressSchema.nullable(),
});
export type CapaRun = z.infer<typeof capaRunSchema>;

export const capaMatchesSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string().min(1),
    sha256: digestSchema,
    bytes: nonnegativeSafeInteger,
  }),
  rules_path: z
    .string()
    .nullable()
    .describe("The caller's rules_path, or null when capa used its own rules"),
  rule_set: z
    .strictObject({
      sha256: digestSchema.describe(
        "SHA-256 of the staged rules manifest: one line per staged rule file, its SHA-256, two spaces and its path relative to rules_path with / separators, each line ending in a newline, sorted by path in code unit order. A single rule file is listed by its file name",
      ),
      files: nonnegativeSafeInteger.describe(
        "Rule files staged: rules_path itself when it is a file, or every .yml file under the directory that capa loads, outside directories whose name contains .git",
      ),
      bytes: nonnegativeSafeInteger,
    })
    .nullable()
    .describe(
      "The rules capa read, copied into the hashed snapshot; null when capa used its own rules",
    ),
  format: z.enum(CAPA_INPUT_FORMATS).nullable(),
  capa: capaRunSchema,
  rules: z.array(capaRuleMatchSchema),
  coverage: z.strictObject({
    status: knownCoverageStatusSchema.describe(
      "partial when match addresses beyond max_matches_per_rule are unlisted, or when file_limitation_rules is not empty",
    ),
    matched_rules: nonnegativeSafeInteger,
    library_rules: nonnegativeSafeInteger.describe(
      "Matched library and subscope rules capa uses as building blocks; not listed",
    ),
    match_addresses: nonnegativeSafeInteger,
    listed_match_addresses: nonnegativeSafeInteger,
    file_limitation_rules: z
      .array(z.string().min(1))
      .describe(
        "capa file-limitation rules that matched, such as its packer, installer or AutoIt rule; the listed matches may describe the wrapper rather than the program",
      ),
  }),
  limits: z.strictObject({
    max_matches_per_rule: effectiveLimit,
    max_output_bytes: effectiveLimit,
    command_timeout_ms: effectiveLimit,
    max_file_bytes: nonnegativeSafeInteger,
    max_rule_files: nonnegativeSafeInteger,
    max_rule_bytes: nonnegativeSafeInteger,
  }),
  limitations: z.array(z.string().min(1)).min(1),
});
export type CapaMatches = z.infer<typeof capaMatchesSchema>;
export type CapaSettingSource = z.infer<typeof settingSource>;

export interface CapaSettingValue {
  readonly value: number;
  readonly source: CapaSettingSource;
}

export interface CapaScanSettings {
  readonly max_matches_per_rule: CapaSettingValue;
  readonly max_output_bytes: CapaSettingValue;
  readonly command_timeout_ms: CapaSettingValue;
}
