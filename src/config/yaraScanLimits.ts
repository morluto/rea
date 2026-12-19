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

export const resolveYaraScanSettings = (
  request: Partial<Record<keyof YaraScanSettings, number>>,
  environment: Readonly<Record<string, string | undefined>>,
  settings: AnalysisSettingsReader | undefined,
): Result<YaraScanSettings, ConfigurationError> =>
  resolveNumericScanSettings(SETTINGS, request, environment, settings);
