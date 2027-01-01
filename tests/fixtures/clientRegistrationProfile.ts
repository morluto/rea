import {
  supportedClientDefinition,
  type SetupClient,
  type SupportedClientName,
} from "../../src/application/SupportedClients.js";

export const cursorJsonClient = (configPath: string) => ({
  ...setupClientAt("cursor", configPath),
  format: "json" as const,
});

export const supportedClientRegistrationProfile = (name: SupportedClientName) =>
  supportedClientDefinition(name).registrationProfile;

export const setupClientAt = <const Facts extends Partial<SetupClient>>(
  name: SupportedClientName,
  configPath: string,
  facts?: Facts,
) => ({
  name,
  registrationProfile: supportedClientRegistrationProfile(name),
  configPath,
  ...(facts as Facts),
});
