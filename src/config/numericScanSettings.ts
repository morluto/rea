import { launchAnalysisSetting } from "./analysisSettings.js";
import type {
  AnalysisSettingId,
  AnalysisSettingsReader,
} from "../domain/analysisSettings.js";
import type { ConfigurationError } from "../domain/configurationErrors.js";
import { err, ok, type Result } from "../domain/result.js";

export interface NumericScanSettingValue {
  readonly value: number;
  readonly source: "request" | "runtime" | "setting" | "default";
}

export const resolveNumericScanSettings = <Parameter extends string>(
  settingIds: Readonly<Record<Parameter, AnalysisSettingId>>,
  request: Partial<Record<Parameter, number>>,
  environment: Readonly<Record<string, string | undefined>>,
  settings: AnalysisSettingsReader | undefined,
): Result<Record<Parameter, NumericScanSettingValue>, ConfigurationError> => {
  const overrides = settings?.().overrides;
  const resolved: Partial<Record<Parameter, NumericScanSettingValue>> = {};
  for (const parameter of Object.keys(settingIds) as Parameter[]) {
    const setting = settingIds[parameter];
    const requested = request[parameter];
    const override = overrides?.[setting];
    if (requested !== undefined) {
      resolved[parameter] = { value: requested, source: "request" };
      continue;
    }
    if (override !== undefined && override !== null) {
      resolved[parameter] = { value: override, source: "runtime" };
      continue;
    }
    const launch = launchAnalysisSetting(setting, environment);
    if (!launch.ok) return err(launch.error);
    resolved[parameter] = {
      value: launch.value.value as number,
      source: launch.value.source,
    };
  }
  return ok(resolved as Record<Parameter, NumericScanSettingValue>);
};
