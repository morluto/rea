import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArtifactResourceScope } from "../../src/resources/ArtifactResourceScope.js";
import type { ClientRegistrationCommand } from "../../src/domain/clientRegistrationCommand.js";
import {
  registerMcpClient,
  registerMcpClients,
} from "../../src/application/McpClientRegistration.js";
import {
  mcpClientRegistrationProfile,
  type McpRegistrationClient,
} from "../../src/application/McpRegistrationCatalog.js";
import { HOST_PLATFORM } from "../../src/platform/HostPlatform.js";
import { createTestTempDirectory } from "./temporaryDirectory.js";

export const globalClient = (
  configPath: string,
  format: McpRegistrationClient["format"] = "amp",
  id: McpRegistrationClient["id"] = "amp",
): Extract<McpRegistrationClient, { scope: "global" }> => ({
  id,
  displayName: id,
  registrationProfile: mcpClientRegistrationProfile(id),
  configPath,
  format,
  scope: "global",
});

export const registerMcpClientOnHost = (
  client: McpRegistrationClient,
  launcher: ClientRegistrationCommand,
  signal: AbortSignal | undefined,
  resources: ArtifactResourceScope,
) =>
  registerMcpClient(
    client,
    launcher,
    signal,
    resources,
    HOST_PLATFORM.platform,
  );

export const registerMcpClientsOnHost = (
  clients: readonly McpRegistrationClient[],
  launcher: ClientRegistrationCommand,
  signal: AbortSignal | undefined,
  resources: ArtifactResourceScope,
) =>
  registerMcpClients(
    clients,
    launcher,
    signal,
    resources,
    HOST_PLATFORM.platform,
  );

export const registrationSettingsFixture =
  (prefix: string) => async (original?: string) => {
    const directory = await createTestTempDirectory(prefix);
    const path = join(directory, "settings.json");
    if (original !== undefined) await writeFile(path, original);
    return { directory, path };
  };
