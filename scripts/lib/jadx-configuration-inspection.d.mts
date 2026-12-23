import type { validateJadxConfiguration } from "../../src/android/JadxConfiguration.js";

type ConfigurationArguments = Parameters<typeof validateJadxConfiguration>;

export function validateVerifierJadxConfiguration(
  configuration: ConfigurationArguments[0],
  environment: ConfigurationArguments[1],
  operation: ConfigurationArguments[2],
  options?: Omit<ConfigurationArguments[3], "resourceOwner" | "operation">,
): ReturnType<typeof validateJadxConfiguration>;
