import { positiveDecimalIntegerSchema } from "../domain/positiveDecimalInteger.js";

import type { AnalysisErrorOptions } from "../domain/analysisErrorBase.js";
import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import {
  type AnalysisResourceConstraintError,
  sessionSettingConstraint,
} from "../domain/analysisErrorCore.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import { currentAnalysisSettingOverride } from "../domain/analysisOperationSnapshot.js";
import {
  ARTIFACT_MEMBER_COUNT_SETTING,
  DEFAULT_ARTIFACT_MEMBER_COUNT,
  MAXIMUM_ARTIFACT_READER_COUNT,
  type ArtifactMemberCount,
} from "../domain/artifactReaderLimits.js";
import { ConfigurationError } from "../domain/configurationErrors.js";

export const ZIP_MEMBER_COUNT_PARAMETER = "artifact_limits.zip.member_count";

const CONSTRAINT = `REA_ARTIFACT_MEMBER_COUNT must be a decimal integer from 1 to ${String(MAXIMUM_ARTIFACT_READER_COUNT)} members; the default is ${String(DEFAULT_ARTIFACT_MEMBER_COUNT)}.`;

const memberCountRecovery = `On a running MCP session, call update_analysis_settings for ${ARTIFACT_MEMBER_COUNT_SETTING}, then retry. For CLI or future REA processes, correct REA_ARTIFACT_MEMBER_COUNT in the launch environment.`;

export const artifactMemberCountSchema = positiveDecimalIntegerSchema(
  1,
  MAXIMUM_ARTIFACT_READER_COUNT,
  CONSTRAINT,
);

export const runtimeArtifactMemberCount = (
  environment: Readonly<Record<string, string | undefined>>,
  read?: AnalysisSettingsReader,
): ArtifactMemberCount => {
  const override =
    read?.().overrides[ARTIFACT_MEMBER_COUNT_SETTING] ??
    currentAnalysisSettingOverride(ARTIFACT_MEMBER_COUNT_SETTING);
  if (override !== undefined) return { value: override, source: "runtime" };
  const raw = environment.REA_ARTIFACT_MEMBER_COUNT;
  if (raw === undefined)
    return { value: DEFAULT_ARTIFACT_MEMBER_COUNT, source: "default" };
  const parsed = artifactMemberCountSchema.safeParse(raw);
  if (!parsed.success)
    throw new ConfigurationError(CONSTRAINT, {
      remediationAction: memberCountRecovery,
      settings: [
        {
          setting: "REA_ARTIFACT_MEMBER_COUNT",
          constraint: CONSTRAINT,
          update_mode: "runtime",
          pending_restart: false,
        },
      ],
    });
  return { value: parsed.data, source: "setting" };
};

export const operationZipMemberCount = (
  environment: Readonly<Record<string, string | undefined>>,
  read?: AnalysisSettingsReader,
): ArtifactMemberCount => runtimeArtifactMemberCount(environment, read);

export const zipMemberCountReason = (effectiveValue: number): string =>
  `ZIP admission reached ${ARTIFACT_MEMBER_COUNT_SETTING} at ${String(effectiveValue)} count. ${memberCountRecovery}`;

export const zipMemberCountRefusal = (
  operation: string,
  resolved: ArtifactMemberCount,
  options?: Pick<
    AnalysisErrorOptions,
    "cause" | "cleanup" | "partialObservation"
  >,
): AnalysisResourceConstraintError =>
  sessionSettingConstraint(
    operation,
    "capacity",
    zipMemberCountReason(resolved.value),
    { member_count: resolved.value },
    {
      ...options,
      limit: analysisSettingLimit(
        ARTIFACT_MEMBER_COUNT_SETTING,
        resolved.value,
        resolved.source,
      ),
    },
  );

export const zipMemberCountConstraint = (
  operation: string,
  cause: Pick<AnalysisErrorOptions, "cleanup" | "partialObservation"> & {
    readonly readerLimit?:
      | { readonly parameter: string; readonly effective_value: number }
      | undefined;
  },
  resolved: ArtifactMemberCount,
): AnalysisResourceConstraintError | undefined => {
  const limit = cause.readerLimit;
  if (limit?.parameter !== ZIP_MEMBER_COUNT_PARAMETER) return undefined;
  return zipMemberCountRefusal(
    operation,
    limit.effective_value === resolved.value
      ? resolved
      : { value: limit.effective_value, source: resolved.source },
    {
      cause,
      cleanup: cause.cleanup,
      partialObservation: cause.partialObservation,
    },
  );
};
