import { resolveCapaScanSettings } from "../../config/capaScanLimits.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";
import type { AnalysisSettingsReader } from "../../domain/analysisSettings.js";
import type { Evidence } from "../../domain/evidence.js";
import { err, type Result } from "../../domain/result.js";
import {
  CAPA_FILE_BYTES,
  CAPA_RULE_BYTES,
  CAPA_RULE_FILES,
  capaMatchesSchema,
  INSPECT_CAPA_MATCHES_OPERATION,
  inspectCapaMatchesInputSchema,
  type CapaMatches,
  type CapaScanSettings,
  type InspectCapaMatchesInput,
} from "../../domain/capa/capaMatches.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { CapaMatchesPort } from "../../ports/capa/CapaMatchesPort.js";
import {
  callerAnalysisParameters,
  parseAnalysisInput,
} from "../AnalysisInput.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import {
  completeProviderEvidence,
  retainCompletedArtifactEvidence,
} from "../ProviderOperationExecution.js";

const OPERATION = INSPECT_CAPA_MATCHES_OPERATION;

/** Shared caller validation, limit resolution and Evidence provenance for CLI/MCP. */
export class CapaMatchesService {
  constructor(
    readonly provider: CapaMatchesPort,
    readonly environment: Readonly<Record<string, string | undefined>>,
    readonly settings?: AnalysisSettingsReader,
  ) {}

  close(): Promise<void> {
    return this.provider.close();
  }

  async inspect(
    rawInput: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const input = parseAnalysisInput(
      OPERATION,
      rawInput,
      inspectCapaMatchesInputSchema,
      options?.signal,
    );
    if (!input.ok) return input;
    const settings = resolveCapaScanSettings(
      input.value,
      this.environment,
      this.settings,
    );
    if (!settings.ok) return settings;
    const parameters = callerAnalysisParameters(rawInput)(input.value);
    const buildEvidence = (report: CapaMatches): Evidence =>
      observedFileEvidence(
        report,
        this.provider.identity,
        OPERATION,
        parameters,
        report.rules_path === null
          ? []
          : [{ kind: "artifact-path" as const, path: report.rules_path }],
      );
    const inspected = await this.provider.inspect(
      { input: input.value, settings: settings.value },
      options,
    );
    if (!inspected.ok) {
      const partial = capaMatchesSchema.safeParse(
        inspected.error.partialObservation,
      );
      if (
        partial.success &&
        validReport(partial.data, input.value, settings.value)
      )
        retainCompletedArtifactEvidence(
          inspected.error,
          buildEvidence(partial.data),
        );
      return inspected;
    }
    const report = capaMatchesSchema.safeParse(inspected.value);
    if (
      !report.success ||
      !validReport(report.data, input.value, settings.value)
    )
      return err(
        new AnalysisOutputError(
          OPERATION,
          "capa provider returned malformed output or changed the selected file identity.",
        ),
      );
    return completeProviderEvidence(
      buildEvidence(report.data),
      options?.signal,
    );
  }
}

const validReport = (
  report: CapaMatches,
  input: InspectCapaMatchesInput,
  settings: CapaScanSettings,
): boolean => {
  let listed = 0;
  let counted = 0;
  let withinBound = true;
  for (const rule of report.rules) {
    listed += rule.match_addresses.length;
    counted += rule.match_count;
    if (
      rule.match_addresses.length > settings.max_matches_per_rule.value ||
      rule.match_addresses.length > rule.match_count
    )
      withinBound = false;
  }
  return (
    withinBound &&
    report.artifact.path === input.path &&
    report.rules_path === (input.rules_path ?? null) &&
    report.format === (input.format ?? null) &&
    JSON.stringify(report.limits) ===
      JSON.stringify({
        ...settings,
        max_file_bytes: input.max_file_bytes ?? CAPA_FILE_BYTES.default_value,
        max_rule_files: input.max_rule_files ?? CAPA_RULE_FILES.default_value,
        max_rule_bytes: input.max_rule_bytes ?? CAPA_RULE_BYTES.default_value,
      }) &&
    report.coverage.matched_rules === report.rules.length &&
    report.coverage.listed_match_addresses === listed &&
    report.coverage.match_addresses === counted &&
    report.coverage.status ===
      (listed < counted || report.coverage.file_limitation_rules.length > 0
        ? "partial"
        : "complete")
  );
};
