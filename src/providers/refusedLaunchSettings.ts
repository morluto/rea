import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import type { ConfigurationError } from "../domain/configurationErrors.js";

export const refusedLaunchSettings = (
  error: ConfigurationError,
  unsetEffect: string,
) => {
  const failure = projectAnalysisError(error);
  const settings = [...new Set(error.settings.map(({ setting }) => setting))];
  return {
    status: "unavailable" as const,
    code: "open_options_invalid" as const,
    reason: failure.message,
    remediation: `Ask the person whether to correct or unset ${settings.join(", ")} in the environment that starts REA (the shell or the MCP client's registration), then restart REA. ${unsetEffect}`,
    diagnostics: { configuration_details: failure.details ?? null },
  };
};
