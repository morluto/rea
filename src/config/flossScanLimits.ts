import { resolveNumericScanSettings } from "./numericScanSettings.js";
import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import type { ConfigurationError } from "../domain/configurationErrors.js";
import type { Result } from "../domain/result.js";
import type { FlossScanSettings } from "../domain/floss/flossStrings.js";

const SETTINGS = {
  max_strings: "floss.max_strings",
  max_output_bytes: "floss.max_output_bytes",
  command_timeout_ms: "floss.command_timeout_ms",
} as const satisfies Record<keyof FlossScanSettings, string>;

export const resolveFlossScanSettings = (
  request: Partial<Record<keyof FlossScanSettings, number>>,
  environment: Readonly<Record<string, string | undefined>>,
  settings: AnalysisSettingsReader | undefined,
): Result<FlossScanSettings, ConfigurationError> =>
  resolveNumericScanSettings(SETTINGS, request, environment, settings);
