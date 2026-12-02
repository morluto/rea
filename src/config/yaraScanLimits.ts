import { resolveNumericScanSettings } from "./numericScanSettings.js";
import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import type { ConfigurationError } from "../domain/configurationErrors.js";
import type { Result } from "../domain/result.js";
import type { YaraScanSettings } from "../domain/yara/yaraMatches.js";

const SETTINGS = {
  max_matches: "yara.max_matches",
  max_output_bytes: "yara.max_output_bytes",
  command_timeout_ms: "yara.command_timeout_ms",
} as const satisfies Record<keyof YaraScanSettings, string>;

/**
 * Resolve each yara control: the caller's argument, then the accepted runtime
 * override, then the launch seed, then the default. An invalid seed is
 * refused rather than replaced by the default.
 */
export const resolveYaraScanSettings = (
  request: Partial<Record<keyof YaraScanSettings, number>>,
  environment: Readonly<Record<string, string | undefined>>,
  settings: AnalysisSettingsReader | undefined,
): Result<YaraScanSettings, ConfigurationError> =>
  resolveNumericScanSettings(SETTINGS, request, environment, settings);
