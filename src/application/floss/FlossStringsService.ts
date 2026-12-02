import { resolveFlossScanSettings } from "../../config/flossScanLimits.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";
import type { AnalysisSettingsReader } from "../../domain/analysisSettings.js";
import type { Evidence } from "../../domain/evidence.js";
import { err, type Result } from "../../domain/result.js";
import {
  FLOSS_FILE_BYTES,
  flossRequestedTypes,
  flossStringsSchema,
  INSPECT_FLOSS_STRINGS_OPERATION,
  inspectFlossStringsInputSchema,
  type FlossStrings,
  type FlossScanSettings,
  type InspectFlossStringsInput,
} from "../../domain/floss/flossStrings.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { FlossStringsPort } from "../../ports/floss/FlossStringsPort.js";
import {
  callerAnalysisParameters,
  parseAnalysisInput,
} from "../AnalysisInput.js";
import { observedFileEvidence } from "../observedFileEvidence.js";
import {
  completeProviderEvidence,
  retainCompletedArtifactEvidence,
} from "../ProviderOperationExecution.js";

const OPERATION = INSPECT_FLOSS_STRINGS_OPERATION;

/** Shared caller validation, limit resolution and Evidence provenance for CLI/MCP. */
export class FlossStringsService {
  constructor(
    readonly provider: FlossStringsPort,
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
      inspectFlossStringsInputSchema,
      options?.signal,
    );
    if (!input.ok) return input;
    const settings = resolveFlossScanSettings(
      input.value,
      this.environment,
      this.settings,
    );
    if (!settings.ok) return settings;
    const parameters = callerAnalysisParameters(rawInput)(input.value);
    const buildEvidence = (report: FlossStrings): Evidence =>
      observedFileEvidence(
        report,
        this.provider.identity,
        OPERATION,
        parameters,
        [],
      );
    const inspected = await this.provider.inspect(
      { input: input.value, settings: settings.value },
      options,
    );
    if (!inspected.ok) {
      const partial = flossStringsSchema.safeParse(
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
    const report = flossStringsSchema.safeParse(inspected.value);
    if (
      !report.success ||
      !validReport(report.data, input.value, settings.value)
    )
      return err(
        new AnalysisOutputError(
          OPERATION,
          "floss provider returned malformed output or changed the selected file identity.",
        ),
      );
    return completeProviderEvidence(
      buildEvidence(report.data),
      options?.signal,
    );
  }
}

const validReport = (
  report: FlossStrings,
  input: InspectFlossStringsInput,
  settings: FlossScanSettings,
): boolean => {
  const listed = report.strings.length;
  const counted = report.classes.reduce((sum, entry) => sum + entry.count, 0);
  const classListed = report.classes.reduce(
    (sum, entry) => sum + entry.listed,
    0,
  );
  const unexamined = report.classes.some((entry) => !entry.examined);
  return (
    listed <= settings.max_strings.value &&
    classListed === listed &&
    report.classes.every((entry) => entry.listed <= entry.count) &&
    report.artifact.path === input.path &&
    report.format === (input.format ?? null) &&
    JSON.stringify(report.string_types) ===
      JSON.stringify(flossRequestedTypes(input)) &&
    JSON.stringify(report.classes.map((entry) => entry.type)) ===
      JSON.stringify(report.string_types) &&
    JSON.stringify(report.limits) ===
      JSON.stringify({
        ...settings,
        max_file_bytes: input.max_file_bytes ?? FLOSS_FILE_BYTES.default_value,
      }) &&
    report.coverage.listed_strings === listed &&
    report.coverage.strings === counted &&
    report.coverage.status ===
      (listed < counted || unexamined ? "partial" : "complete")
  );
};
