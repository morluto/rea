import { launchAnalysisSetting } from "./analysisSettings.js";
import { currentAnalysisSettingOverride } from "../domain/analysisOperationSnapshot.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import type { AnalysisSettingLimit } from "../domain/analysisSettings.js";
import type { ConfigurationError } from "../domain/configurationErrors.js";
import { err, ok, type Result } from "../domain/result.js";

export const PRODUCER_OUTPUT_BYTES_SETTING = "producer.output_bytes" as const;

export interface ProducerOutputBytes {
  readonly value: number;
  readonly source: NonNullable<AnalysisSettingLimit["source"]>;
}

export interface ProducerOutputCeiling {
  readonly defaultValue: number;
  readonly maximum: number;
}

const clamp = (value: number, ceiling: ProducerOutputCeiling | undefined) =>
  ceiling === undefined ? value : Math.min(value, ceiling.maximum);

export const resolveProducerOutputBytes = (
  request: number | undefined,
  environment: Readonly<Record<string, string | undefined>>,
  ceiling?: ProducerOutputCeiling,
): Result<ProducerOutputBytes, ConfigurationError> => {
  if (request !== undefined) return ok({ value: request, source: "request" });
  const override = currentAnalysisSettingOverride(
    PRODUCER_OUTPUT_BYTES_SETTING,
  );
  if (override !== undefined)
    return ok({ value: clamp(override, ceiling), source: "runtime" });
  const launched = launchAnalysisSetting(
    PRODUCER_OUTPUT_BYTES_SETTING,
    environment,
  );
  if (!launched.ok) return err(launched.error);
  const source = launched.value.source;
  if (ceiling !== undefined && source === "default")
    return ok({ value: ceiling.defaultValue, source: "default" });
  return ok({
    value: clamp(launched.value.value ?? 0, ceiling),
    source,
  });
};

export const producerOutputBytesLimit = (
  budget: ProducerOutputBytes,
  maximum?: number,
): AnalysisSettingLimit => {
  const limit = analysisSettingLimit(
    PRODUCER_OUTPUT_BYTES_SETTING,
    budget.value,
    budget.source,
  );
  return maximum === undefined
    ? limit
    : { ...limit, maximum: Math.min(limit.maximum, maximum) };
};
