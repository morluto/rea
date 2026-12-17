import { validateJadxConfiguration } from "../../dist/android/JadxConfiguration.js";
import { withVerifierResourceOwner } from "./verifier-file-resources.mjs";

export function validateVerifierJadxConfiguration(
  configuration,
  environment,
  operation,
  options = {},
) {
  return withVerifierResourceOwner((resourceOwner) =>
    validateJadxConfiguration(configuration, environment, operation, {
      ...options,
      resourceOwner,
    }),
  );
}
