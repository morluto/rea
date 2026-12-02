import { launchAnalysisSetting } from "./analysisSettings.js";
import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import type { ConfigurationError } from "../domain/configurationErrors.js";
import { err, ok, type Result } from "../domain/result.js";
import type {
  CapaScanSettings,
  CapaSettingValue,
} from "../domain/capa/capaMatches.js";

const SETTINGS = {
  max_matches_per_rule: "capa.max_matches_per_rule",
  max_output_bytes: "capa.max_output_bytes",
  command_timeout_ms: "capa.command_timeout_ms",
} as const satisfies Record<keyof CapaScanSettings, string>;

/**
 * Resolve each control: the caller's argument, then the accepted runtime
 * override, then the launch seed, then the default. An invalid seed is
 * refused rather than replaced by the default.
 */
export const resolveCapaScanSettings = (
  request: Partial<Record<keyof CapaScanSettings, number>>,
  environment: Readonly<Record<string, string | undefined>>,
  settings: AnalysisSettingsReader | undefined,
): Result<CapaScanSettings, ConfigurationError> => {
  const overrides = settings?.().overrides;
  const resolved: Partial<Record<keyof CapaScanSettings, CapaSettingValue>> =
    {};
  for (const parameter of Object.keys(SETTINGS) as (keyof CapaScanSettings)[]) {
    const setting = SETTINGS[parameter];
    const requested = request[parameter];
    const override = overrides?.[setting];
    if (requested !== undefined) {
      resolved[parameter] = { value: requested, source: "request" };
      continue;
    }
    if (override !== undefined) {
      resolved[parameter] = { value: override, source: "runtime" };
      continue;
    }
    const launch = launchAnalysisSetting(setting, environment);
    if (!launch.ok) return err(launch.error);
    // Every capa setting has a numeric default, so the launch value is a number.
    resolved[parameter] = {
      value: launch.value.value as number,
      source: launch.value.source,
    };
  }
  return ok(resolved as CapaScanSettings);
};
