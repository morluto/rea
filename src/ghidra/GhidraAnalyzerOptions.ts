import { z } from "zod";

import type { AnalysisOperation } from "../ports/AnalysisProvider.js";
import {
  ghidraAnalyzerOptionValueSchema,
  MAX_GHIDRA_ANALYZER_OPTION_NAME_LENGTH,
  MAX_GHIDRA_ANALYZER_OPTIONS,
  type GhidraAnalyzerOption,
} from "../config/ghidraAnalyzerOptions.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";

/** Format of the options file REA writes and of the script's report. */
const GHIDRA_ANALYZER_OPTIONS_FORMAT = "rea-ghidra-analyzer-options-v1";

/** Ghidra option types the pre-analysis script can set. */
const GHIDRA_SETTABLE_OPTION_TYPES = [
  "BOOLEAN_TYPE",
  "INT_TYPE",
  "LONG_TYPE",
  "FLOAT_TYPE",
  "DOUBLE_TYPE",
  "STRING_TYPE",
  "ENUM_TYPE",
] as const;

const nameSchema = z
  .string()
  .min(1)
  .max(MAX_GHIDRA_ANALYZER_OPTION_NAME_LENGTH);

const committedOptionSchema = z.strictObject({
  analyzer: nameSchema,
  option: nameSchema,
  value: ghidraAnalyzerOptionValueSchema,
});

/**
 * What the pre-analysis script did with each committed option, in committed
 * order. `applied` carries Ghidra's option type and the value it read back;
 * `not_applicable` names an installed analyzer Ghidra did not register for
 * this program, so its options could not be set.
 */
export const ghidraAnalyzerOptionReportSchema = z.strictObject({
  format: z.literal(GHIDRA_ANALYZER_OPTIONS_FORMAT),
  options: z
    .array(
      z.discriminatedUnion("status", [
        committedOptionSchema.extend({
          status: z.literal("applied"),
          type: z.enum(GHIDRA_SETTABLE_OPTION_TYPES),
          effective: z.string().max(4096),
        }),
        committedOptionSchema.extend({ status: z.literal("not_applicable") }),
      ]),
    )
    .min(1)
    .max(MAX_GHIDRA_ANALYZER_OPTIONS),
});
export type GhidraAnalyzerOptionReport = z.infer<
  typeof ghidraAnalyzerOptionReportSchema
>;

/** The canonical file the pre-analysis script reads; values keep their JSON types. */
export const ghidraAnalyzerOptionsFile = (
  options: readonly GhidraAnalyzerOption[],
): string =>
  `${JSON.stringify({ format: GHIDRA_ANALYZER_OPTIONS_FORMAT, options })}\n`;

/** Read the analyzer-option commitment back from a resolved profile. */
export const ghidraProfileAnalyzerOptions = (
  parameters: Readonly<Record<string, unknown>>,
): readonly GhidraAnalyzerOption[] | undefined => {
  const options = parameters.analysis_options;
  if (typeof options !== "object" || options === null) return undefined;
  const committed = z
    .array(committedOptionSchema)
    .safeParse((options as Record<string, unknown>).analyzer_options);
  return committed.success ? committed.data : undefined;
};

const sameOption = (
  left: GhidraAnalyzerOption,
  right: GhidraAnalyzerOption,
): boolean =>
  left.analyzer === right.analyzer &&
  left.option === right.option &&
  left.value === right.value;

/** Whether two canonical option lists select the same overrides. */
export const sameGhidraAnalyzerOptions = (
  left: readonly GhidraAnalyzerOption[] | undefined,
  right: readonly GhidraAnalyzerOption[] | undefined,
): boolean =>
  left === undefined || right === undefined
    ? left === right
    : left.length === right.length &&
      left.every((option, index) => {
        const other = right[index];
        return other !== undefined && sameOption(option, other);
      });

/** Fail closed when the session did not account for exactly the committed options. */
export const ghidraAnalyzerOptionFailure = (
  committed: readonly GhidraAnalyzerOption[] | undefined,
  report: GhidraAnalyzerOptionReport | undefined,
  operation: AnalysisOperation,
): ProviderAdapterError | undefined => {
  if (committed === undefined && report === undefined) return undefined;
  const reason =
    committed === undefined
      ? "The Ghidra session reported REA_GHIDRA_ANALYZER_OPTIONS outcomes that the profile did not commit."
      : report === undefined
        ? "The Ghidra session did not report the outcome of the committed REA_GHIDRA_ANALYZER_OPTIONS."
        : !sameGhidraAnalyzerOptions(committed, report.options)
          ? "The Ghidra session reported REA_GHIDRA_ANALYZER_OPTIONS outcomes that differ from the committed profile."
          : undefined;
  return reason === undefined
    ? undefined
    : new ProviderAdapterError("ghidra", operation, {
        diagnostics: { reason },
      });
};

/** Name committed options whose analyzer Ghidra did not register for this program. */
export const ghidraAnalyzerOptionLimitations = (
  report: GhidraAnalyzerOptionReport | undefined,
): readonly string[] => {
  const skipped =
    report?.options.filter(({ status }) => status === "not_applicable") ?? [];
  return skipped.length === 0
    ? []
    : [
        `Ghidra did not register ${[
          ...new Set(skipped.map(({ analyzer }) => analyzer)),
        ].join(
          ", ",
        )} for this program, so REA_GHIDRA_ANALYZER_OPTIONS set nothing for ${skipped
          .map(({ analyzer, option }) => `${analyzer}.${option}`)
          .join(
            ", ",
          )}; the analysis profile still commits every configured option.`,
      ];
};
