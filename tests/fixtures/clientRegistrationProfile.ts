import {
  supportedClientDefinition,
  type SupportedClientName,
} from "../../src/application/SupportedClients.js";

export const cursorJsonClient = (configPath: string) => ({
  ...setupClientAt("cursor", configPath),
  format: "json" as const,
});

export const supportedClientRegistrationProfile = (name: SupportedClientName) =>
  supportedClientDefinition(name).registrationProfile;

export const setupClientAt = (
  name: SupportedClientName,
  configPath: string,
) => ({
  name,
  registrationProfile: supportedClientRegistrationProfile(name),
  configPath,
});
