import { z } from "zod";

import type { AnalysisOperation } from "../ports/AnalysisProvider.js";
import {
  MAX_GHIDRA_DISABLED_ANALYZER_NAME_LENGTH,
  MAX_GHIDRA_DISABLED_ANALYZER_NAMES,
} from "../config/ghidraDisabledAnalyzers.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";

const reportSchema = <Status extends "disabled" | "enabled">(
  format: string,
  status: Status,
) =>
  z.strictObject({
    format: z.literal(format),
    analyzers: z
      .array(
        z.strictObject({
          name: z.string().min(1).max(MAX_GHIDRA_DISABLED_ANALYZER_NAME_LENGTH),
          status: z.enum([status, "not_applicable"]),
        }),
      )
      .min(1)
      .max(MAX_GHIDRA_DISABLED_ANALYZER_NAMES),
  });

export const ghidraDisabledAnalyzerReportSchema = reportSchema(
  "rea-ghidra-disabled-analyzers-v1",
  "disabled",
);
export type GhidraDisabledAnalyzerReport = z.infer<
  typeof ghidraDisabledAnalyzerReportSchema
>;

export const ghidraEnabledAnalyzerReportSchema = reportSchema(
  "rea-ghidra-enabled-analyzers-v1",
  "enabled",
);
export type GhidraEnabledAnalyzerReport = z.infer<
  typeof ghidraEnabledAnalyzerReportSchema
>;

type AnalyzerReport =
  | GhidraDisabledAnalyzerReport
  | GhidraEnabledAnalyzerReport;

export const ghidraDisabledAnalyzerPreset = (
  entries: readonly string[],
): string => `ghidra-default+disabled:${entries.join(",")}`;

export const ghidraEnabledAnalyzerPreset = (
  entries: readonly string[],
): string => `+enabled:${entries.join(",")}`;

const analyzerFailure = (
  setting: string,
  committed: readonly string[] | undefined,
  report: AnalyzerReport | undefined,
  operation: AnalysisOperation,
): ProviderAdapterError | undefined => {
  if (committed === undefined && report === undefined) return undefined;
  const reason =
    committed === undefined
      ? `The Ghidra session reported ${setting} outcomes that the profile did not commit.`
      : report === undefined
        ? `The Ghidra session did not report the outcome of the committed ${setting}.`
        : report.analyzers.length !== committed.length ||
            report.analyzers.some(
              ({ name }, index) => name !== committed[index],
            )
          ? `The Ghidra session reported ${setting} outcomes for analyzers that differ from the committed profile.`
          : undefined;
  return reason === undefined
    ? undefined
    : new ProviderAdapterError("ghidra", operation, {
        diagnostics: { reason },
      });
};

export const ghidraDisabledAnalyzerFailure = (
  committed: readonly string[] | undefined,
  report: GhidraDisabledAnalyzerReport | undefined,
  operation: AnalysisOperation,
): ProviderAdapterError | undefined =>
  analyzerFailure(
    "REA_GHIDRA_DISABLED_ANALYZERS",
    committed,
    report,
    operation,
  );

export const ghidraEnabledAnalyzerFailure = (
  committed: readonly string[] | undefined,
  report: GhidraEnabledAnalyzerReport | undefined,
  operation: AnalysisOperation,
): ProviderAdapterError | undefined =>
  analyzerFailure("REA_GHIDRA_ENABLED_ANALYZERS", committed, report, operation);

const analyzerLimitations = (
  setting: string,
  verb: string,
  preset: (entries: readonly string[]) => string,
  report: AnalyzerReport | undefined,
): readonly string[] =>
  report?.analyzers.some(({ status }) => status === "not_applicable") === true
    ? [
        `Applied analyzer preset: ${preset(
          report.analyzers.map(({ name, status }) =>
            status === "not_applicable" ? `${name}(n/a)` : name,
          ),
        )}. Ghidra did not register the (n/a) analyzers for this program, so ${setting} had nothing to ${verb} for them; the analysis profile still commits every configured name.`,
      ]
    : [];

export const ghidraDisabledAnalyzerLimitations = (
  report: GhidraDisabledAnalyzerReport | undefined,
): readonly string[] =>
  analyzerLimitations(
    "REA_GHIDRA_DISABLED_ANALYZERS",
    "disable",
    ghidraDisabledAnalyzerPreset,
    report,
  );

export const ghidraEnabledAnalyzerLimitations = (
  report: GhidraEnabledAnalyzerReport | undefined,
): readonly string[] =>
  analyzerLimitations(
    "REA_GHIDRA_ENABLED_ANALYZERS",
    "enable",
    (entries) => `ghidra-default${ghidraEnabledAnalyzerPreset(entries)}`,
    report,
  );
